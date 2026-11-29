(() => {
  const state = {
    matches: [],
    selectedId: null,
    minute: 53,
    meta: null,
    live: null,
    liveFilter: null, // null = all; Set of league slugs
    similarFilter: null,
    selectedLive: null, // Live tab pitch selection
    selectedSimilarLive: null, // Similar tab live chiclet
    liveTimer: null,
    trackTimer: null,
    lineupTimer: null,
    similarTimer: null,
    timelines: {},
    liveTickTimer: null,
    chicletOrder: [],
    chicletDrag: false,
    collapsed: new Set(),
    winprob: null,
    selectedWpId: null,
    wpFocus: null, // {kind:'day', date} | {kind:'bucket', league, bucket}
    liveScope: "live", // "live" | "upcoming" (today, not started) | "finished"
    htBoard: null, // /api/halftime/zero payload
    htFilter: null, // null = all; Set of league slugs
    htScope: "archive", // "archive" | "similar"
    htSimilar: {}, // event_id → /api/halftime/similar payload
    htTimer: null,
    htLoading: false,
    clinical: null, // /api/clinical board: leagues[slug].teams[]
    standings: null, // /api/live/standings: leagues[slug].teams[id]
    playerEvents: null, // /api/live/player-events for the open pitch panel
    playerCard: null, // {side, name, full, keeper, inMinute, subFor} of the open player card
    clinicalTimer: null,
    sigDay: null, // "YYYY-MM-DD" local day selected on the Signals daily bars
    zeroDay: null, // same, on the 0–0 NG last-30 daily bars
    sigSignals: [],
    quiet: null, // /api/halftime/quiet board for the Live-tab quiet-start graphs
    quietLeague: null, // league slug picked on those graphs; null = ALL
    quietTimer: null,
    last5Open: {}, // chiclet event_id → {league, event_id, side, index} of the LAST 5 chip whose panel is open
    archiveTimelines: {}, // "league:event_id" → /api/archive/timeline payload, "loading", or {error}
  };

  const HT_POLL_MS = 20000;
  const CLINICAL_POLL_MS = 10 * 60 * 1000;
  const NOGOAL_POLL_MS = 20000;

  const LIVE_POLL_MS = 8000;
  const TIMELINE_FRESH_MS = 5000;
  const ORDER_KEY = "eeesoc:chicletOrder";
  const COLLAPSE_KEY = "eeesoc:chicletCollapsed";
  const SCOPE_KEY = "eeesoc:liveScope";
  const FINISHED_DAYS_BACK = 1;

  function loadLiveScope() {
    try {
      const v = localStorage.getItem(SCOPE_KEY);
      if (v === "finished" || v === "upcoming") return v;
      return "live";
    } catch (err) {
      return "live";
    }
  }

  function persistLiveScope(scope) {
    state.liveScope = scope;
    try {
      localStorage.setItem(SCOPE_KEY, scope);
    } catch (err) {
      /* private mode — scope lives for the session only */
    }
  }

  function isFinishedMatch(m) {
    return m?.state === "post";
  }

  const DEAD_STATUS = ["postponed", "canceled", "cancelled", "suspended", "abandoned", "forfeit"];
  const FT_RE = /(?<![a-z])(ft(?:-pens)?|full[\s-]?time|final|aet|after\s+extra)(?![a-z])/i;
  const KO_AHEAD_S = 45;
  const KO_STALE_IN_S = 4 * 3600 + 15 * 60;

  function matchStatusBlob(m) {
    return `${m?.detail || ""} ${m?.clock || ""} ${m?.state || ""}`.toLowerCase();
  }

  function isDeadMatch(m) {
    const blob = matchStatusBlob(m);
    return DEAD_STATUS.some((w) => blob.includes(w));
  }

  function looksFinished(m) {
    if (isDeadMatch(m)) return false;
    return FT_RE.test(matchStatusBlob(m));
  }

  function isLiveMatch(m) {
    if (!m || isDeadMatch(m) || isFinishedMatch(m) || looksFinished(m)) return false;
    if (m.state !== "in") return false;
    const d = kickoffDate(m);
    if (!d) return true;
    const elapsed = (Date.now() - d.getTime()) / 1000;
    return elapsed >= -KO_AHEAD_S && elapsed <= KO_STALE_IN_S;
  }

  function kickoffDate(m) {
    if (!m?.start) return null;
    const d = new Date(m.start);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function isSameLocalDay(d, now = new Date()) {
    return (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    );
  }

  function isUpcomingMatch(m) {
    if (m?.state !== "pre" || isDeadMatch(m)) return false;
    const d = kickoffDate(m);
    return !!(d && isSameLocalDay(d));
  }

  function upcomingKick(m) {
    const d = kickoffDate(m);
    if (!d) return "KO";
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function upcomingWhen(m) {
    const d = kickoffDate(m);
    if (!d) return "Kickoff today";
    const time = upcomingKick(m);
    return isSameLocalDay(d) ? `Today ${time}` : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  }

  function matchClockLabel(m) {
    if (isFinishedMatch(m)) return "FT";
    if (isUpcomingMatch(m)) return upcomingWhen(m);
    return m?.clock || "LIVE";
  }

  function matchInScope(m, scope) {
    if (scope === "finished") return isFinishedMatch(m);
    if (scope === "upcoming") return isUpcomingMatch(m);
    if (scope === "live") return isLiveMatch(m);
    return true;
  }

  function loadChicletOrder() {
    try {
      const raw = JSON.parse(localStorage.getItem(ORDER_KEY) || "[]");
      return Array.isArray(raw) ? raw.map(String) : [];
    } catch (err) {
      return [];
    }
  }

  function persistChicletOrder(order) {
    state.chicletOrder = order;
    try {
      localStorage.setItem(ORDER_KEY, JSON.stringify(order));
    } catch (err) {
      /* private mode — order lives for the session only */
    }
  }

  function loadCollapsed() {
    try {
      const raw = JSON.parse(localStorage.getItem(COLLAPSE_KEY) || "[]");
      return new Set(Array.isArray(raw) ? raw.map(String) : []);
    } catch (err) {
      return new Set();
    }
  }

  function persistCollapsed() {
    try {
      localStorage.setItem(COLLAPSE_KEY, JSON.stringify([...state.collapsed]));
    } catch (err) {
      /* private mode — collapse lives for the session only */
    }
  }

  function isCollapsed(id) {
    return state.collapsed.has(String(id));
  }

  function applyCollapsed(el, collapsed) {
    if (!el) return;
    el.classList.toggle("collapsed", collapsed);
    const chev = el.querySelector(".mc-collapse");
    if (chev) {
      chev.setAttribute("aria-expanded", collapsed ? "false" : "true");
      chev.title = collapsed ? "Expand chiclet" : "Collapse chiclet";
      chev.textContent = collapsed ? "▸" : "▾";
    }
  }

  function toggleCollapsed(id) {
    const key = String(id);
    if (state.collapsed.has(key)) state.collapsed.delete(key);
    else state.collapsed.add(key);
    persistCollapsed();
    document.querySelectorAll(`.match-chiclet[data-event-id="${CSS.escape(key)}"]`).forEach((el) => {
      applyCollapsed(el, state.collapsed.has(key));
    });
    document.querySelectorAll(`.match-chiclet-league[data-group-key="${CSS.escape(key)}"]`).forEach((el) => {
      applyGroupCollapsed(el, key);
    });
  }

  function setAllCollapsed(ids, collapsed) {
    for (const id of ids) {
      if (collapsed) state.collapsed.add(String(id));
      else state.collapsed.delete(String(id));
    }
    persistCollapsed();
    document.querySelectorAll(".match-chiclet[data-event-id]").forEach((el) => {
      applyCollapsed(el, isCollapsed(el.dataset.eventId));
    });
    document.querySelectorAll(".match-chiclet-league[data-group-key]").forEach((el) => {
      applyGroupCollapsed(el, el.dataset.groupKey);
    });
  }

  function applyGroupCollapsed(block, groupKey) {
    if (!block) return;
    const collapsed = isCollapsed(groupKey);
    block.classList.toggle("collapsed", collapsed);
    const chev = block.querySelector(".match-chiclet-league-label .mc-collapse");
    if (chev) {
      chev.setAttribute("aria-expanded", collapsed ? "false" : "true");
      chev.title = collapsed ? "Expand group" : "Collapse group";
      chev.textContent = collapsed ? "▸" : "▾";
    }
  }

  function bindGroupCollapse(block, groupKey) {
    applyGroupCollapsed(block, groupKey);
    const label = block.querySelector(".match-chiclet-league-label");
    if (!label || label.dataset.bound === "1") return;
    label.dataset.bound = "1";
    const onToggle = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleCollapsed(groupKey);
    };
    label.addEventListener("click", onToggle);
    label.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") onToggle(e);
    });
  }

  function bindCollapse(btn) {
    applyCollapsed(btn, isCollapsed(btn.dataset.eventId));
    const chev = btn.querySelector(".mc-collapse");
    if (!chev || chev.dataset.bound === "1") return;
    chev.dataset.bound = "1";
    const onToggle = (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleCollapsed(btn.dataset.eventId);
    };
    chev.addEventListener("click", onToggle);
    chev.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") onToggle(e);
    });
  }

  function collapseToggleHtml(id) {
    const collapsed = isCollapsed(id);
    return `<span class="mc-collapse" role="button" tabindex="0" aria-expanded="${
      collapsed ? "false" : "true"
    }" title="${collapsed ? "Expand chiclet" : "Collapse chiclet"}">${collapsed ? "▸" : "▾"}</span>`;
  }

  function orderRows(rows) {
    const order = state.chicletOrder || [];
    if (!order.length) return rows;
    const idx = new Map(order.map((id, i) => [String(id), i]));
    return [...rows].sort((a, b) => {
      const ia = idx.has(String(a.event_id)) ? idx.get(String(a.event_id)) : order.length;
      const ib = idx.has(String(b.event_id)) ? idx.get(String(b.event_id)) : order.length;
      return ia - ib;
    });
  }

  const $ = (sel) => document.querySelector(sel);

  function switchTab(name) {
    document.querySelectorAll(".tab").forEach((tab) => {
      const on = tab.dataset.tab === name;
      tab.classList.toggle("active", on);
      tab.setAttribute("aria-selected", on ? "true" : "false");
    });
    document.querySelectorAll(".panel").forEach((panel) => {
      const on = panel.id === `panel-${name}`;
      panel.classList.toggle("active", on);
      panel.hidden = !on;
    });
    if (name === "live" || name === "similar") refreshLive();
    if (name === "winprob") refreshWinprob();
    if (name === "halftime") refreshHalftime();
    else stopHalftimeTimer();
    if (name === "signals") refreshSignals();
    if (name === "bets") refreshBets();
    if (name === "zero") refreshZero();
  }

  // ---------------------------------------------------------------------------
  // Bets tab — today's no-more-goals alarms, won / lost / live, by league
  // ---------------------------------------------------------------------------

  const BET_WINDOW_DAYS = 30;

  function tallyBets(list) {
    const won = list.filter((s) => s.status === "held").length;
    const lost = list.filter((s) => s.status === "busted").length;
    const live = list.filter((s) => s.status === "open").length;
    const voided = list.filter((s) => s.status === "void").length;
    const settled = won + lost;
    return {
      fired: list.length,
      won,
      lost,
      live,
      void: voided,
      settled,
      hit_pct: settled ? Math.round((100 * won) / settled) : null,
    };
  }

  function betsInWindow(list, days, nowSec) {
    const cutoff = (nowSec ?? Date.now() / 1000) - Math.max(1, days) * 86400;
    return (list || []).filter((s) => (Number(s.fired_at) || 0) >= cutoff);
  }

  function betsLeagueKey(g) {
    return g.league_slug || g.league_chiclet || g.key || "other";
  }

  function betsLeagueMap(list) {
    const map = new Map();
    for (const g of betsByLeague(list || [])) {
      map.set(betsLeagueKey(g), g);
      if (g.league_chiclet) map.set(g.league_chiclet, g);
    }
    return map;
  }

  function betsRecordLine(t) {
    if (!t || !t.fired) return "no alarms";
    if (!t.settled) {
      return `${t.fired} alarm${t.fired === 1 ? "" : "s"} · none settled`;
    }
    const pct = t.hit_pct != null ? ` · ${t.hit_pct}%` : "";
    return `${t.won} / ${t.settled}${pct}`;
  }

  function betsByLeague(list) {
    const map = new Map();
    for (const s of list || []) {
      const key = s.league_slug || s.league_chiclet || "other";
      if (!map.has(key)) {
        map.set(key, {
          key,
          league_slug: s.league_slug || "",
          league_chiclet: s.league_chiclet || s.league_slug || "Other",
          league_name: s.league_name || "",
          signals: [],
        });
      }
      const g = map.get(key);
      if (s.league_chiclet) g.league_chiclet = s.league_chiclet;
      if (s.league_name && !g.league_name) g.league_name = s.league_name;
      g.signals.push(s);
    }
    return [...map.values()]
      .map((g) => {
        g.signals.sort((a, b) => (Number(b.fired_at) || 0) - (Number(a.fired_at) || 0));
        return { ...g, ...tallyBets(g.signals) };
      })
      .sort((a, b) => b.fired - a.fired || String(a.league_chiclet).localeCompare(String(b.league_chiclet)));
  }

  function betTone(status) {
    if (status === "held") return "won";
    if (status === "busted") return "lost";
    if (status === "void") return "void";
    return "live";
  }

  function betResultWord(status) {
    if (status === "held") return "Won";
    if (status === "busted") return "Lost";
    if (status === "void") return "Void";
    return "Live";
  }

  function betBarHtml(t) {
    const n = Math.max(1, t.fired);
    const segs = [
      ["won", t.won],
      ["lost", t.lost],
      ["live", t.live],
      ["void", t.void],
    ]
      .filter(([, c]) => c)
      .map(([cls, c]) => `<i class="bets-bar-${cls}" style="width:${((100 * c) / n).toFixed(1)}%"></i>`)
      .join("");
    return `<span class="bets-bar" aria-hidden="true">${segs}</span>`;
  }

  function betCardHtml(s) {
    const tone = betTone(s.status);
    const half = s.period === 1 ? "1H" : "2H";
    const end = s.period === 1 ? "HT" : "FT";
    const p = s.eval?.p_no_goal_pct;
    const odds = s.eval?.break_even_odds;
    const score = s.final_score || s.score || [0, 0];
    let detail = "Waiting for the half to finish";
    if (s.status === "held") detail = `Held to ${end} — no goal after ${s.fired_minute}′`;
    else if (s.status === "busted") {
      const note = String(s.resolved_note || "").replace(/^ at /, "");
      detail = note ? `Goal ${note}` : `Goal after the ${s.fired_minute}′ alarm`;
    } else if (s.status === "void") detail = "Game left the board before the half resolved";
    const meta = [
      p != null ? `P ${p}%` : "",
      odds != null ? `take if odds ≥ ${odds}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `<article class="bets-card ${tone}">
      <span class="bets-card-result">${betResultWord(s.status)}</span>
      <span class="bets-card-half">${half} · fired ${s.fired_minute}′</span>
      <div class="bets-card-match"><b>${escapeHtml(shortName(s.home || "Home"))}</b> ${Number(score[0]) || 0}–${Number(score[1]) || 0} <b>${escapeHtml(shortName(s.away || "Away"))}</b></div>
      <p class="bets-card-bet">No more goals this half</p>
      <p class="bets-card-detail">${escapeHtml(detail)}</p>
      ${meta ? `<p class="bets-card-meta">${escapeHtml(meta)}</p>` : ""}
    </article>`;
  }

  function betsRecordTileHtml(t, label) {
    const frac = t && t.settled ? `${t.won} / ${t.settled}` : t && t.fired ? "0 / 0" : "—";
    const hit = t && t.hit_pct != null ? `${t.hit_pct}% won` : t && t.fired ? "waiting on results" : "no alarms";
    const live = t && t.live ? ` · ${t.live} live` : "";
    return `<div class="bets-record">
      <div class="bets-record-label">${escapeHtml(label)}</div>
      <div class="bets-record-main">${escapeHtml(frac)}</div>
      <div class="bets-record-meta">${escapeHtml(hit)}${escapeHtml(live)}</div>
    </div>`;
  }

  function betsHeroHtml(t, whenLabel, last30, season) {
    const hit = t.hit_pct != null ? `${t.hit_pct}% won` : "waiting on results";
    const settled = t.settled
      ? `${t.won} of ${t.settled} settled`
      : t.fired
        ? "none settled yet"
        : "no alarms yet";
    return `<div class="bets-hero">
      <div class="bets-hero-when">${escapeHtml(whenLabel)}</div>
      <div class="bets-hero-score">
        <span class="bets-stat won"><b>${t.won}</b> won</span>
        <span class="bets-stat lost"><b>${t.lost}</b> lost</span>
        <span class="bets-stat live"><b>${t.live}</b> live</span>
        ${t.void ? `<span class="bets-stat void"><b>${t.void}</b> void</span>` : ""}
      </div>
      ${t.fired ? betBarHtml(t) : ""}
      <p class="bets-hero-sub">${t.fired} alarm${t.fired === 1 ? "" : "s"} today · ${settled} · ${hit}</p>
      <div class="bets-records">
        ${betsRecordTileHtml(last30, `Last ${BET_WINDOW_DAYS} days`)}
        ${betsRecordTileHtml(season, "Season")}
      </div>
    </div>`;
  }

  function betsLeagueWindows(last30, season) {
    return `last ${BET_WINDOW_DAYS}: ${betsRecordLine(last30)} · season ${betsRecordLine(season)}`;
  }

  function betsLeagueHtml(g, last30, season) {
    const name = g.league_name && g.league_name !== g.league_chiclet ? g.league_name : "";
    const sub = g.settled
      ? `${g.won} won · ${g.lost} lost${g.live ? ` · ${g.live} live` : ""}${g.hit_pct != null ? ` · ${g.hit_pct}%` : ""}`
      : `${g.fired} alarm${g.fired === 1 ? "" : "s"}${g.live ? ` · ${g.live} still live` : ""}`;
    return `<section class="bets-league">
      <header class="bets-league-head">
        <div>
          <h2>${escapeHtml(g.league_chiclet || "League")}</h2>
          ${name ? `<p>${escapeHtml(name)}</p>` : ""}
        </div>
        <div class="bets-league-score"><b>${g.won}</b><span>/ ${g.settled || g.fired} won today</span></div>
      </header>
      <p class="bets-league-sub">${escapeHtml(sub)}</p>
      <p class="bets-league-windows">${escapeHtml(betsLeagueWindows(last30, season))}</p>
      <div class="bets-grid">${g.signals.map(betCardHtml).join("")}</div>
    </section>`;
  }

  function betsLeagueRecordRow(g, last30, season) {
    const name = g.league_name && g.league_name !== g.league_chiclet ? g.league_name : "";
    return `<div class="bets-league-row">
      <div>
        <b>${escapeHtml(g.league_chiclet || "League")}</b>
        ${name ? `<span>${escapeHtml(name)}</span>` : ""}
      </div>
      <div class="bets-league-row-score">
        <span>last ${BET_WINDOW_DAYS} ${escapeHtml(betsRecordLine(last30))}</span>
        <span>season ${escapeHtml(betsRecordLine(season))}</span>
      </div>
    </div>`;
  }

  function betsOtherLeaguesHtml(seasonLeagues, todayKeys, last30Map) {
    const others = (seasonLeagues || []).filter((g) => !todayKeys.has(betsLeagueKey(g)));
    if (!others.length) return "";
    return `<section class="bets-other-leagues">
      <header class="bets-league-head">
        <div><h2>Other leagues</h2><p>No alarm today — last ${BET_WINDOW_DAYS} days and season</p></div>
      </header>
      ${others
        .map((g) => {
          const key = betsLeagueKey(g);
          return betsLeagueRecordRow(g, last30Map.get(key) || last30Map.get(g.league_chiclet), g);
        })
        .join("")}
    </section>`;
  }

  function renderBetsBoard(signals) {
    const mount = $("#betsBoard");
    if (!mount) return;
    const nowSec = Date.now() / 1000;
    const todayKey = sigDayKey(nowSec);
    const today = (signals || []).filter((s) => sigDayKey(s.fired_at) === todayKey);
    const last30List = betsInWindow(signals || [], BET_WINDOW_DAYS, nowSec);
    const t = tallyBets(today);
    const last30 = tallyBets(last30List);
    const season = tallyBets(signals || []);
    const leagues = betsByLeague(today);
    const last30Map = betsLeagueMap(last30List);
    const seasonMap = betsLeagueMap(signals || []);
    const seasonLeagues = betsByLeague(signals || []);
    const todayKeys = new Set(leagues.map(betsLeagueKey));
    const when = sigDayLabel(todayKey);
    const todayHtml = leagues
      .map((g) => {
        const key = betsLeagueKey(g);
        return betsLeagueHtml(g, last30Map.get(key) || last30Map.get(g.league_chiclet), seasonMap.get(key) || seasonMap.get(g.league_chiclet) || g);
      })
      .join("");
    const othersHtml = betsOtherLeaguesHtml(seasonLeagues, todayKeys, last30Map);
    const empty = today.length
      ? ""
      : `<div class="bets-empty">
          <p>No no-more-goals alarms have fired today.</p>
          <p class="sig-muted">An alarm fires once per half when P(no goal) clears the threshold inside the betting window. Live games show the reading on each chiclet; the Signals tab has the model.</p>
        </div>`;
    mount.innerHTML = `${betsHeroHtml(t, when, last30, season)}${empty}${todayHtml}${othersHtml}`;
  }

  async function refreshBets(opts = {}) {
    const stamp = $("#betsStamp");
    const quiet = Boolean(opts.quiet);
    try {
      const rec = await (await fetch("/api/nogoal/signals")).json();
      state.sigSignals = rec.signals || [];
      renderBetsBoard(state.sigSignals);
      const nowSec = Date.now() / 1000;
      const today = (state.sigSignals || []).filter((s) => sigDayKey(s.fired_at) === sigDayKey(nowSec));
      const t = tallyBets(today);
      const last30 = tallyBets(betsInWindow(state.sigSignals || [], BET_WINDOW_DAYS, nowSec));
      const season = tallyBets(state.sigSignals || []);
      if (stamp) {
        stamp.textContent = `last ${BET_WINDOW_DAYS}: ${betsRecordLine(last30)} · season ${betsRecordLine(season)}${
          t.fired ? ` · today ${t.won} won · ${t.lost} lost${t.live ? ` · ${t.live} live` : ""}` : ""
        }`;
      }
    } catch (err) {
      if (quiet) return;
      if (stamp) stamp.textContent = "bets unavailable";
      const mount = $("#betsBoard");
      if (mount && !mount.innerHTML) {
        mount.innerHTML = `<div class="bets-empty"><p>Couldn’t load today’s alarms.</p></div>`;
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Signals tab — no-goal policy backtest, calibration and the live signal log
  // ---------------------------------------------------------------------------

  function sigTable(head, rows) {
    return `<table class="sig-table"><thead><tr>${head.map((h) => `<th>${h}</th>`).join("")}</tr></thead><tbody>${rows
      .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
      .join("")}</tbody></table>`;
  }

  function sigWhen(ts) {
    if (!ts) return "";
    const d = new Date(ts * 1000);
    return `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
  }

  function sigDayKey(ts) {
    const d = new Date((Number(ts) || 0) * 1000);
    if (Number.isNaN(d.getTime())) return "";
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  function sigDayLabel(key) {
    const [y, m, d] = String(key || "").split("-").map(Number);
    if (!y || !m || !d) return key || "";
    return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }

  function groupSignalsByDay(signals) {
    const map = new Map();
    for (const s of signals || []) {
      const key = sigDayKey(s.fired_at);
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(s);
    }
    return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }

  function dayBucket(key, list) {
    const held = list.filter((s) => s.status === "held").length;
    const busted = list.filter((s) => s.status === "busted").length;
    const open = list.filter((s) => s.status === "open").length;
    const voided = list.filter((s) => s.status === "void").length;
    const done = held + busted;
    return {
      key,
      held,
      busted,
      open,
      void: voided,
      fired: list.length,
      hit_pct: done ? Math.round((100 * held) / done) : null,
    };
  }

  function dailyBarsHtml(days, selected, opts = {}) {
    if (!days.length) return "";
    const compact = Boolean(opts.compact);
    const slotPx = compact ? 38 : 52;
    const W = Math.max(320, days.length * slotPx + 16);
    const H = 118;
    const padL = 6;
    const padR = 6;
    const padT = 16;
    const padB = 26;
    const innerH = H - padT - padB;
    const max = Math.max(1, ...days.map((d) => d.fired));
    const slot = (W - padL - padR) / days.length;
    const bw = Math.min(compact ? 26 : 34, Math.max(compact ? 10 : 14, slot - 10));
    const last = days.length - 1;
    const bars = days
      .map((d, i) => {
        const x = padL + i * slot + (slot - bw) / 2;
        let y = padT + innerH;
        const segs = [];
        const stack = [
          ["held", d.held],
          ["busted", d.busted],
          ["open", d.open],
          ["void", d.void],
        ];
        for (const [cls, n] of stack) {
          if (!n) continue;
          const h = (n / max) * innerH;
          y -= h;
          segs.push(`<rect class="sig-day-${cls}" x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${h.toFixed(1)}"/>`);
        }
        const frameY = padT + innerH - (d.fired / max) * innerH;
        const frameH = (d.fired / max) * innerH;
        const hit = !d.fired ? "" : d.hit_pct != null ? `${d.held}/${d.held + d.busted}` : `${d.fired}`;
        const title = d.fired
          ? `${sigDayLabel(d.key)} · ${d.held} held · ${d.busted} busted${d.open ? ` · ${d.open} open` : ""}${d.void ? ` · ${d.void} void` : ""}`
          : `${sigDayLabel(d.key)} · no signals`;
        const short = new Date(`${d.key}T00:00:00`).toLocaleDateString([], { month: "short", day: "numeric" });
        const showLabel = !compact || i === 0 || i === last || i % 2 === 0 || d.key === selected;
        return `<g class="sig-day${d.key === selected ? " on" : ""}" role="button" tabindex="0" data-sig-day="${escapeHtml(d.key)}" aria-label="${escapeHtml(title)}">
          <title>${escapeHtml(title)}</title>
          <rect class="sig-day-frame" x="${x.toFixed(1)}" y="${frameY.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(frameH, 2).toFixed(1)}"/>
          ${segs.join("")}
          <text class="sig-day-count" x="${(x + bw / 2).toFixed(1)}" y="${Math.max(padT - 2, frameY - 3).toFixed(1)}" text-anchor="middle">${hit}</text>
          <text class="sig-day-label" x="${(x + bw / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${showLabel ? escapeHtml(short) : ""}</text>
        </g>`;
      })
      .join("");
    return `<svg class="sig-days-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Daily no-goal signal record">${bars}</svg>`;
  }

  function signalStatusLabel(s) {
    if (s.status === "held") return "✅ held";
    if (s.status === "busted") return `❌ busted ${s.resolved_minute ?? ""}′`.trim();
    if (s.status === "void") return "⚪ void";
    return "⏳ open";
  }

  function signalOutcomeHtml(list) {
    return `<div class="sig-outcome">${list
      .map((s) => {
        const p = s.eval?.p_no_goal_pct;
        const half = s.period === 1 ? "1H" : "2H";
        return `<span class="sig-outcome-pill ${escapeHtml(s.status || "open")}" title="${escapeHtml(signalStatusLabel(s))}">${half} ${s.fired_minute}′ · ${signalStatusLabel(s)}${p != null ? ` · P ${p}%` : ""}</span>`;
      })
      .join("")}</div>`;
  }

  function matchFromSignals(list) {
    const s = list[0];
    const scored = list.find((x) => x.final_score) || list.find((x) => x.status !== "open") || s;
    const score = scored.final_score || scored.score || [0, 0];
    const open = list.some((x) => x.status === "open");
    return {
      event_id: String(s.event_id || ""),
      home: s.home || "Home",
      away: s.away || "Away",
      home_id: s.home_id || "",
      away_id: s.away_id || "",
      home_score: Number(score[0]) || 0,
      away_score: Number(score[1]) || 0,
      league_slug: s.league_slug || "",
      league_chiclet: s.league_chiclet || "",
      league_name: s.league_name || "",
      start: s.start || "",
      clock: open ? s.clock || "LIVE" : "FT",
      state: open ? "in" : "post",
    };
  }

  function bindDailyBars(root, onPick) {
    if (!root) return;
    root.querySelectorAll("[data-sig-day]").forEach((el) => {
      const pick = () => (onPick || selectSigDay)(el.dataset.sigDay);
      el.addEventListener("click", (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        pick();
      });
      el.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" || ev.key === " ") {
          ev.preventDefault();
          pick();
        }
      });
    });
  }

  function selectSigDay(key) {
    state.sigDay = key || null;
    const root = $("#sigRecord");
    if (root) {
      root.querySelectorAll("[data-sig-day]").forEach((el) => {
        el.classList.toggle("on", el.dataset.sigDay === state.sigDay);
      });
    }
    renderSignalDayGames();
  }

  function renderDayGameChiclets(mount, signals, dayKey, opts = {}) {
    if (!mount) return;
    const byDay = new Map(groupSignalsByDay(signals));
    const list = dayKey ? byDay.get(dayKey) || [] : [];
    if (!dayKey || (!list.length && opts.hideWhenEmpty)) {
      mount.hidden = true;
      mount.innerHTML = "";
      return;
    }
    mount.hidden = false;
    const held = list.filter((s) => s.status === "held").length;
    const busted = list.filter((s) => s.status === "busted").length;
    const blurb =
      typeof opts.blurb === "function"
        ? opts.blurb(list, held, busted)
        : `${list.length} signal${list.length === 1 ? "" : "s"} · ${held} held · ${busted} busted — each chiclet is the game as ESPN filed it.`;
    const gridId = opts.gridId || "sigDayGrid";
    if (!list.length) {
      mount.innerHTML = `<h3>${escapeHtml(sigDayLabel(dayKey))}</h3>
        <p class="sig-muted">${escapeHtml(opts.empty || "No signals this day.")}</p>`;
      return;
    }
    const games = new Map();
    for (const s of list) {
      const id = String(s.event_id || s.key || "");
      if (!games.has(id)) games.set(id, []);
      games.get(id).push(s);
    }
    mount.innerHTML = `<h3>${escapeHtml(sigDayLabel(dayKey))}</h3>
      <p class="sig-muted">${blurb}</p>
      <div class="match-chiclet-row match-chiclet-row-tl" id="${escapeHtml(gridId)}"></div>`;
    const grid = mount.querySelector(`#${gridId}`);
    if (!grid) return;
    for (const group of games.values()) {
      const m = matchFromSignals(group);
      const btn = buildMatchChicletButton(m, null, null, true);
      const power = btn.querySelector(".mc-power");
      const strip = document.createElement("div");
      strip.innerHTML = signalOutcomeHtml(group);
      const node = strip.firstElementChild;
      if (node && power) power.insertAdjacentElement("afterend", node);
      else if (node) btn.prepend(node);
      grid.appendChild(btn);
      if (m.event_id && m.league_slug) {
        loadMatchTimeline(m, btn.querySelector(".mc-timeline"), btn.querySelector(".mc-xg"), { quiet: true });
      }
    }
  }

  function renderSignalDayGames() {
    renderDayGameChiclets($("#sigDayGames"), state.sigSignals, state.sigDay, {
      hideWhenEmpty: true,
      gridId: "sigDayGrid",
    });
  }

  // ---------------------------------------------------------------------------
  // 0–0 NG tab — last 30 days of still-0–0 no-more-goals signals
  // ---------------------------------------------------------------------------

  function isZeroZeroSignal(s) {
    // Fire-time 0–0 only. A 2–0 game that later triggered is left off.
    // Do not use half_goals_at_fire: a 2H alarm at 2–0 can still be 0 this-half goals.
    const ev = s && s.eval;
    if (ev && typeof ev.zero_zero === "boolean") return ev.zero_zero === true;
    if (ev && ev.home_score != null && ev.away_score != null) {
      return (Number(ev.home_score) || 0) + (Number(ev.away_score) || 0) === 0;
    }
    const sc = s && s.score;
    if (Array.isArray(sc) && sc.length >= 2) {
      return (Number(sc[0]) || 0) + (Number(sc[1]) || 0) === 0;
    }
    return false;
  }

  function lastNDayKeys(n, nowSec) {
    const keys = [];
    const now = new Date((nowSec ?? Date.now() / 1000) * 1000);
    now.setHours(12, 0, 0, 0);
    for (let i = Math.max(1, n) - 1; i >= 0; i--) {
      const d = new Date(now.getTime());
      d.setDate(now.getDate() - i);
      keys.push(sigDayKey(d.getTime() / 1000));
    }
    return keys;
  }

  function zeroSignalsLast30(signals, nowSec) {
    const keys = new Set(lastNDayKeys(BET_WINDOW_DAYS, nowSec));
    return (signals || []).filter((s) => isZeroZeroSignal(s) && keys.has(sigDayKey(s.fired_at)));
  }

  function zeroHalfTileHtml(t, label) {
    const frac = t && t.settled ? `${t.won} / ${t.settled}` : t && t.fired ? "0 / 0" : "—";
    const hit = t && t.hit_pct != null ? `${t.hit_pct}% held` : t && t.fired ? "waiting on results" : "no signals";
    const live = t && t.live ? ` · ${t.live} open` : "";
    return `<div class="bets-record">
      <div class="bets-record-label">${escapeHtml(label)}</div>
      <div class="bets-record-main">${escapeHtml(frac)}</div>
      <div class="bets-record-meta">${escapeHtml(hit)}${escapeHtml(live)}</div>
    </div>`;
  }

  function selectZeroDay(key) {
    state.zeroDay = key || null;
    const root = $("#zeroDays");
    if (root) {
      root.querySelectorAll("[data-sig-day]").forEach((el) => {
        el.classList.toggle("on", el.dataset.sigDay === state.zeroDay);
      });
    }
    renderZeroDayGames();
  }

  function renderZeroDayGames(signals) {
    const list = signals || zeroSignalsLast30(state.sigSignals);
    renderDayGameChiclets($("#zeroDayGames"), list, state.zeroDay, {
      hideWhenEmpty: false,
      empty: "No 0–0 no-goal signal fired this day.",
      gridId: "zeroDayGrid",
      blurb: (rows, held, busted) =>
        `${rows.length} 0–0 signal${rows.length === 1 ? "" : "s"} · ${held} held · ${busted} busted — each chiclet is the game as ESPN filed it.`,
    });
  }

  function renderZeroBoard(signals) {
    const mount = $("#zeroBoard");
    if (!mount) return;
    const nowSec = Date.now() / 1000;
    const list = zeroSignalsLast30(signals, nowSec);
    const t = tallyBets(list);
    const h1 = tallyBets(list.filter((s) => Number(s.period) === 1));
    const h2 = tallyBets(list.filter((s) => Number(s.period) === 2));
    const byDay = new Map(groupSignalsByDay(list));
    const days = lastNDayKeys(BET_WINDOW_DAYS, nowSec).map((key) => dayBucket(key, byDay.get(key) || []));
    const withFires = days.filter((d) => d.fired);
    if (!state.zeroDay || !days.some((d) => d.key === state.zeroDay)) {
      state.zeroDay = (withFires.length ? withFires[withFires.length - 1] : days[days.length - 1])?.key || null;
    }
    const hit = t.hit_pct != null ? `${t.hit_pct}% held` : t.fired ? "waiting on results" : "no 0–0 signals";
    const settled = t.settled
      ? `${t.won} of ${t.settled} settled`
      : t.fired
        ? "none settled yet"
        : "none in the last 30 days";
    mount.innerHTML = `
      <div class="bets-hero">
        <div class="bets-hero-when">Last ${BET_WINDOW_DAYS} days · still 0–0 only</div>
        <div class="bets-hero-score">
          <span class="bets-stat won"><b>${t.won}</b> held</span>
          <span class="bets-stat lost"><b>${t.lost}</b> busted</span>
          <span class="bets-stat live"><b>${t.live}</b> open</span>
          ${t.void ? `<span class="bets-stat void"><b>${t.void}</b> void</span>` : ""}
        </div>
        ${t.fired ? betBarHtml(t) : ""}
        <p class="bets-hero-sub">${t.fired} signal${t.fired === 1 ? "" : "s"} · ${settled} · ${hit}</p>
        <div class="bets-records">
          ${zeroHalfTileHtml(h1, "First half")}
          ${zeroHalfTileHtml(h2, "Second half")}
        </div>
      </div>
      <div class="sig-card zero-record" id="zeroDays">
        <h3>Daily record</h3>
        <p class="sig-muted">Each bar is a day — green held, red busted. Click a bar to open those game chiclets. A 2–0 game that later triggered is left off.</p>
        ${days.length ? `<div class="sig-days zero-days">${dailyBarsHtml(days, state.zeroDay, { compact: true })}</div>` : ""}
      </div>
      <div class="sig-card" id="zeroDayGames" hidden></div>`;
    bindDailyBars($("#zeroDays"), selectZeroDay);
    renderZeroDayGames(list);
  }

  async function refreshZero(opts = {}) {
    const stamp = $("#zeroStamp");
    const quiet = Boolean(opts.quiet);
    try {
      const rec = await (await fetch("/api/nogoal/signals")).json();
      state.sigSignals = rec.signals || [];
      renderZeroBoard(state.sigSignals);
      const list = zeroSignalsLast30(state.sigSignals);
      const t = tallyBets(list);
      if (stamp) {
        stamp.textContent = t.fired
          ? `last ${BET_WINDOW_DAYS}: ${t.won} held · ${t.lost} busted${t.live ? ` · ${t.live} open` : ""}${
              t.hit_pct != null ? ` · ${t.hit_pct}%` : ""
            }`
          : `last ${BET_WINDOW_DAYS}: no 0–0 signals`;
      }
    } catch (err) {
      if (quiet) return;
      if (stamp) stamp.textContent = "0–0 signals unavailable";
      const mount = $("#zeroBoard");
      if (mount && !mount.innerHTML) {
        mount.innerHTML = `<div class="bets-empty"><p>Couldn’t load 0–0 no-goal signals.</p></div>`;
      }
    }
  }

  async function refreshSignals() {
    const stamp = $("#sigStamp");
    try {
      const [bt, log] = await Promise.all([
        (await fetch("/api/nogoal/backtest")).json(),
        (await fetch("/api/nogoal/signals")).json(),
      ]);
      const b = bt.backtest || {};
      const model = bt.model || {};
      const w1 = bt.windows?.["1"] || [10, 35];
      const w2 = bt.windows?.["2"] || [50, 78];
      if (stamp) stamp.textContent = `${model.archive_total || 0} archived games · fitted ${sigWhen(model.fitted_at)}`;

      $("#sigConfig").innerHTML = `
        <h3>Trigger</h3>
        <p class="sig-big">≥ ${Math.round((bt.threshold || 0) * 100)}% <span class="sig-muted">P(no goal)</span></p>
        <p>1st half window <b>${w1[0]}′–${w1[1]}′</b> · 2nd half <b>${w2[0]}′–${w2[1]}′</b> · once per half</p>
        <p>Discord: ${bt.webhook ? "<b class='sig-ok'>webhook set</b>" : "<b class='sig-warn'>EEESOC_DISCORD_WEBHOOK unset</b> — evaluating only"}</p>
        <p class="sig-muted">Tune with <code>EEESOC_NOGOAL_THRESHOLD</code>, <code>EEESOC_NOGOAL_WINDOW_1H</code>, <code>EEESOC_NOGOAL_WINDOW_2H</code>.</p>
        <h3>What the archive says</h3>
        <p>Quiet start check — 0–0 with under 4 shots at 15′: <b>${b.quiet_start?.quiet_held_pct ?? "—"}%</b> of ${b.quiet_start?.quiet_n ?? 0} first halves stayed goalless, vs <b>${b.quiet_start?.all_held_pct ?? "—"}%</b> of all ${b.quiet_start?.all_n ?? 0} goalless-at-15′ halves. The shot count barely moves it; the clock, league and score do.</p>
        <p>Stoppage time carries <b>${Math.round((model.stoppage_share?.["1"] || 0) * 100)}%</b> of first-half goals and <b>${Math.round((model.stoppage_share?.["2"] || 0) * 100)}%</b> of second-half goals — a “no goal to HT” bet has to survive 45+.</p>
        <p>Still 0–0 multiplies the remaining goal rate by <b>${model.state_mult?.["1"]?.zero ?? "—"}</b> (1H) / <b>${model.state_mult?.["2"]?.zero ?? "—"}</b> (2H); once a goal is in, <b>${model.state_mult?.["1"]?.scoring ?? "—"}</b> / <b>${model.state_mult?.["2"]?.scoring ?? "—"}</b>.</p>
        <p class="sig-muted">Log loss ${b.log_loss ?? "—"} (${b.log_loss_no_box ?? "—"} without the box factors, ${b.log_loss_time_only ?? "—"} clock-only) over ${b.samples ?? 0} game-minutes.</p>`;

      $("#sigEdge").innerHTML = edgeCardHtml(b.box_edge || {});

      const rec = log || {};
      state.sigSignals = rec.signals || [];
      const byDay = groupSignalsByDay(state.sigSignals);
      const days = byDay.map(([key, list]) => dayBucket(key, list));
      if (!state.sigDay || !days.some((d) => d.key === state.sigDay)) {
        state.sigDay = days.length ? days[days.length - 1].key : null;
      }
      $("#sigRecord").innerHTML = `
        <h3>Live record</h3>
        <p class="sig-big">${rec.held ?? 0}/${rec.resolved ?? 0} <span class="sig-muted">held${rec.hit_pct != null ? ` · ${rec.hit_pct}%` : ""}</span></p>
        <p>${rec.open ?? 0} open signal${(rec.open ?? 0) === 1 ? "" : "s"} right now.</p>
        <p class="sig-muted">A signal is <b>held</b> if the half ended without another goal, <b>busted</b> at the minute one landed. Each bar is a day — green held, red busted. Click a bar to open those game chiclets.</p>
        ${days.length ? `<div class="sig-days">${dailyBarsHtml(days, state.sigDay)}</div>` : ""}`;
      bindDailyBars($("#sigRecord"));
      renderSignalDayGames();

      const rows = (rec.signals || []).slice(0, 60).map((s) => {
        const p = s.eval?.p_no_goal_pct ?? "—";
        const st = signalStatusLabel(s);
        const day = sigDayKey(s.fired_at);
        return [
          `<button type="button" class="sig-log-when" data-sig-day="${escapeHtml(day)}">${sigWhen(s.fired_at)}</button>`,
          escapeHtml(s.league_chiclet || ""),
          `${escapeHtml(s.home)} ${s.score?.[0] ?? 0}–${s.score?.[1] ?? 0} ${escapeHtml(s.away)}`,
          `${s.period === 1 ? "1H" : "2H"} ${s.fired_minute}′`,
          `${p}% (odds ≥ ${s.eval?.break_even_odds ?? "—"})`,
          st,
        ];
      });
      $("#sigLog").innerHTML = `<h3>Signals</h3>${rows.length ? sigTable(["When", "League", "Game", "Fired", "P(no goal)", "Result"], rows) : "<p class='sig-muted'>No signal has fired yet. They appear here and on the live chiclets the moment one does.</p>"}`;
      bindDailyBars($("#sigLog"));

      const pol = (b.policy || []).map((r) => [
        `${Math.round(r.threshold * 100)}%`,
        r.break_even_odds,
        r.h1?.fired ? `${r.h1.fired} (${r.h1.fired_pct}%)` : "—",
        r.h1?.avg_minute != null ? `${r.h1.avg_minute}′` : "—",
        r.h1?.hit_pct != null ? `<b>${r.h1.hit_pct}%</b>` : "—",
        r.h2?.fired ? `${r.h2.fired} (${r.h2.fired_pct}%)` : "—",
        r.h2?.avg_minute != null ? `${r.h2.avg_minute}′` : "—",
        r.h2?.hit_pct != null ? `<b>${r.h2.hit_pct}%</b>` : "—",
      ]);
      $("#sigPolicy").innerHTML = `<h3>What each threshold would have done</h3><p class="sig-muted">Replayed over ${b.archive_total ?? 0} archived games, firing at the first minute inside the window (${w1[0]}′–${w1[1]}′ / ${w2[0]}′–${w2[1]}′) where P cleared the threshold. “Held” is how often the rest of the half really stayed goalless.</p>${sigTable(
        ["Threshold", "Break-even", "1H fired", "1H avg min", "1H held", "2H fired", "2H avg min", "2H held"],
        pol,
      )}`;

      const cal = (b.calibration || []).map((c) => [`${c.bucket}%`, c.n, `${c.predicted_pct}%`, `<b>${c.actual_pct}%</b>`]);
      $("#sigCalibration").innerHTML = `<h3>Does 70% mean 70%?</h3><p class="sig-muted">Every game-minute in the archive, bucketed by the model’s probability, against how often the half really stayed goalless (league factor computed leaving the game out).</p>${sigTable(["Predicted", "Game-minutes", "Mean P", "Actually held"], cal)}`;

      $("#sigLeagues").innerHTML = leagueCardHtml(b, bt, model);
    } catch (err) {
      if (stamp) stamp.textContent = "signals unavailable";
    }
  }

  const STAT_LABEL = { box_entries: "Passes into the box", shots: "Shots", sot: "Shots on target", corners: "Corners", xg: "xG" };

  function edgeCardHtml(edge) {
    if (!edge.fitted) {
      return `<h3>The edge: passes into the box</h3><p class="sig-muted">Box entries are being backfilled for the archive (${edge.records ?? 0} games so far) — the two box factors switch on at 40.</p>`;
    }
    const prof = edge.profile || {};
    const profRows = (prof.rows || []).map((r) => {
      const diff = r.zero - r.goal;
      const pct = r.goal ? Math.round((100 * diff) / r.goal) : 0;
      return [STAT_LABEL[r.stat] || r.stat, r.zero, r.goal, `<b>${pct > 0 ? "+" : ""}${pct}%</b>`];
    });
    const pickRows = (t, key, label) =>
      ((edge.minutes?.[t] || {})[key] || []).map((r) => [label(r.bucket), r.n, `<b>${r.held_pct}%</b>`]);
    const habitLabel = (k) => ({ quiet: "quiet fixture", normal: "normal", busy: "busy fixture" })[k] || k;
    const inplayLabel = (k) => ({ low: "few entries so far", normal: "normal", high: "many entries so far" })[k] || k;
    const m15 = edge.minutes?.["15"] || {};
    const m25 = edge.minutes?.["25"] || {};
    const grid = (m25.grid || []).map((g) => [habitLabel(g.habit), inplayLabel(g.inplay), g.n, `<b>${g.held_pct}%</b>`]);
    const hm = edge.habit_mult?.["1"] || {};
    const im = edge.inplay_mult?.["1"] || {};
    return `
      <h3>The edge: passes into the box</h3>
      <p>Working backwards from the <b>${prof.zero_n ?? 0}</b> first halves that finished 0–0 against the <b>${prof.goal_n ?? 0}</b> that did not: they had the same passes, final-third passes, corners, fouls and cards — the difference is how often the ball was played <b>into the penalty area</b>. Shots and xG differ more over the whole half, but they are mostly the goals themselves; box entries are what you can see early, and once they are in the model shots add nothing out of sample.</p>
      <div class="sig-grid">
        <div>
          <p class="sig-muted">Average per first half</p>
          ${sigTable(["", "0–0 at HT", "Goal in 1H", "Diff"], profRows)}
        </div>
        <div>
          <p class="sig-muted">Still 0–0 at 15′ (${m15.n ?? 0} games, ${m15.held_pct ?? "—"}% held) — by the clubs’ box habit</p>
          ${sigTable(["Fixture", "Games", "Held to HT"], pickRows("15", "habit", habitLabel))}
          <p class="sig-muted">— by entries so far</p>
          ${sigTable(["This half", "Games", "Held to HT"], pickRows("15", "inplay", inplayLabel))}
        </div>
      </div>
      <div class="sig-grid">
        <div>
          <p class="sig-muted">Still 0–0 at 25′ (${m25.n ?? 0} games, ${m25.held_pct ?? "—"}% held) — by entries so far</p>
          ${sigTable(["Entries", "Games", "Held to HT"], (m25.entries || []).map((r) => [r.bucket, r.n, `<b>${r.held_pct}%</b>`]))}
          <p class="sig-muted">— by the clubs’ box habit</p>
          ${sigTable(["Fixture", "Games", "Held to HT"], pickRows("25", "habit", habitLabel))}
        </div>
        <div>
          <p class="sig-muted">Both together at 25′</p>
          ${sigTable(["Fixture", "This half", "Games", "Held to HT"], grid)}
        </div>
      </div>
      <p class="sig-muted">In the model: remaining goal rate × (fixture box habit)<sup>${edge.habit_beta?.["1"] ?? "—"}</sup> × (entries so far vs the archive pace)<sup>${edge.inplay_beta?.["1"] ?? "—"}</sup>, fitted on top of clock × league × score so nothing is counted twice. That works out to ×${hm.quiet ?? "—"} for a quiet fixture and ×${hm.busy ?? "—"} for a busy one; ×${im.low ?? "—"} when the box has hardly been reached and ×${im.high ?? "—"} when it has been busy. Habit is leave-one-out in the backtest — a club’s own game never feeds its own number. Archive rate: ${edge.per_half?.["1"] ?? "—"} entries per first half, ${edge.per_half?.["2"] ?? "—"} per second.</p>`;
  }

  function leagueCardHtml(b, bt, model) {
    const rows = b.leagues || [];
    const th = Math.round((b.league_threshold ?? bt.threshold ?? 0.65) * 100);
    const allow = bt.allowed_leagues || [];
    const split = (c) => (c && c.top_pct != null ? `<b>${c.top_pct}%</b> / ${c.bottom_pct}% <span class="sig-muted">(${c.n})</span>` : c && c.n ? `<span class="sig-muted">n=${c.n}</span>` : "—");
    const table = rows
      .filter((r) => r.games >= 3)
      .map((r) => [
        `${escapeHtml(r.league)}${r.enabled ? "" : " <span class='sig-warn'>off</span>"}`,
        r.games,
        r.goals_per_game ?? "—",
        r.goals_1h_per_game ?? "—",
        r.ht_zero_pct != null ? `${r.ht_zero_pct}%` : "—",
        r.box_1h_per_game ?? "—",
        `<b>${r.factor ?? "—"}</b>`,
        r.fired ? `${r.fired} (${r.fired_pct}%)` : "—",
        r.hit_pct != null ? `<b>${r.hit_pct}%</b>` : "—",
        r.avg_minute != null ? `${r.avg_minute}′` : "—",
        split(r.cuts?.["15"]),
        split(r.cuts?.["25"]),
      ]);
    return `
      <h3>League by league</h3>
      <p>Every league has its own quirks — Liga Profesional averages ${rows[0]?.goals_per_game ?? "—"} goals a game and is 0–0 at the break ${rows[0]?.ht_zero_pct ?? "—"}% of the time; the Eredivisie ${rows.find((r) => r.league === "ned.1")?.goals_per_game ?? "—"} and ${rows.find((r) => r.league === "ned.1")?.ht_zero_pct ?? "—"}%. The model handles that with the <b>league factor</b> on the goal rate (against the archive-wide ${model.goals_per_game ?? "—"} goals per game, shrunk over 20 games). The box-entry edge was tested league by league as well: measuring “quiet / busy” against each league’s own pace and fitting the exponents per league were both <i>worse</i> out of sample — a busy MLS fixture really is more dangerous than a quiet Liga ARG one, and 20–140 games per league is not enough to fit separately. The same pooled model is used everywhere; this table shows where it earns its keep.</p>
      <p class="sig-muted">“Fired / held” replays the trigger at the current ${th}% threshold in this league. “Split at 15′ / 25′” takes the league’s own goalless games at that minute and shows the held rate of the more-confident half against the less-confident half (leave-one-out) — the gap is the edge inside that league; equal numbers mean the model cannot tell its games apart. Restrict firing with <code>EEESOC_NOGOAL_LEAGUES=mex.1,eng.2,…</code>${allow.length ? ` — currently <b>${allow.map(escapeHtml).join(", ")}</b>` : " (all leagues on)"}.</p>
      ${sigTable(["League", "Games", "Goals", "1H goals", "0–0 at HT", "Box / 1H", "Factor", "Fired", "Held", "Avg min", "Split 15′", "Split 25′"], table)}`;
  }

  function escapeHtml(s) {
    return String(s)
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");
  }

  // Club-type tags and articles that carry no identity: FC, VfB, TSG, SV, de, …
  const TEAM_DROP = /^(fc|cf|afc|sc|ac|as|ss|ud|cd|rc|rcd|vfb|vfl|vfr|tsg|tsv|sv|fsv|bsc|spvgg|fk|nk|sk|kv|krc|rsc|gks|the|&|and|de|del|di|da|do|of|la|le)$/i;
  // Trailing words shared by many clubs: Newcastle United → Newcastle.
  const TEAM_GENERIC = /^(united|city|town|athletic|rovers|wanderers|albion|hotspur|county)$/i;
  // Leading brands shared by many clubs: Borussia Dortmund → Dortmund, not Borussia.
  const TEAM_BRAND = /^(borussia|eintracht|bayer|dynamo|dinamo|lokomotiv|spartak|fortuna|viktoria|deportivo|olympique|racing|real)$/i;
  // Ordinals and founding years: "1." FC Köln, Mainz "05", Hoffenheim "1899".
  const TEAM_NUMBER = /^\d+\.?$/;
  // Leading words that only make a place with the next one: New England, San Jose, St. Louis.
  const TEAM_PLACE = /^(new|san|los|las|st\.?|saint|santa|sankt)$/i;
  // Names whose natural short form is wrong or ambiguous. Keyed without accents.
  const TEAM_NICK = {
    "manchester united": ["Man United", "Man Utd"],
    "manchester city": ["Man City"],
    "wolverhampton wanderers": ["Wolves"],
    "brighton hove albion": ["Brighton"],
    "nottingham forest": ["Nottm Forest", "Forest"],
    "sheffield united": ["Sheff Utd"],
    "sheffield wednesday": ["Sheff Wed"],
    "west bromwich albion": ["West Brom"],
    "borussia monchengladbach": ["Gladbach"],
    "paris saint germain": ["PSG"],
    "olympique lyonnais": ["Lyon"],
    "internazionale": ["Inter"],
    "sporting kansas city": ["Sporting KC"],
    "new england revolution": ["New England", "Revolution", "Revs"],
    "new york red bulls": ["NY Red Bulls", "Red Bulls"],
    "new york city": ["New York City", "NYCFC"],
    "inter miami": ["Inter Miami", "Miami"],
    "d.c. united": ["DC United"],
    "los angeles": ["LAFC"],
  };

  function teamNameKey(parts) {
    return parts
      .join(" ")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function teamNameParts(name) {
    return String(name || "")
      .replace(/-/g, " ")
      .split(/\s+/)
      .filter((p) => p && !TEAM_DROP.test(p.replace(/\./g, "")));
  }

  function teamNick(parts, maxLen) {
    const names = TEAM_NICK[teamNameKey(parts)];
    if (!names) return "";
    return names.find((n) => n.length <= maxLen) || "";
  }

  // "1. FC Union Berlin" → "Union Berlin", "Borussia Dortmund" → "Dortmund",
  // "Newcastle United" → "Newcastle", "Manchester United" → "Man United".
  function shortTeamName(name, maxLen) {
    const s = String(name || "").trim();
    if (!s) return "";
    const parts = teamNameParts(s);
    const nick = parts.length ? teamNick(parts, maxLen) : "";
    if (nick) return nick;
    if (s.length <= maxLen) return s;
    if (!parts.length) return `${s.slice(0, Math.max(1, maxLen - 1))}…`;
    // Numbers only go when a word is left to carry the name (1860 Munich keeps its year).
    let words = parts.filter((p) => !TEAM_NUMBER.test(p));
    if (!words.length) words = parts;
    // Drop trailing "United" / "City" / … so the first name can stand alone.
    while (words.length > 1 && TEAM_GENERIC.test(words[words.length - 1])) words.pop();
    const core = words.join(" ");
    if (core.length <= maxLen) return core;
    // A shared brand up front says less than the city after it.
    if (words.length > 1 && TEAM_BRAND.test(words[0].normalize("NFD").replace(/[\u0300-\u036f]/g, ""))) {
      const rest = words.slice(1).join(" ");
      if (rest.length <= maxLen) return rest;
    }
    // "New", "San", "St." name nothing on their own: the place is two words.
    const place = words.length > 1 && TEAM_PLACE.test(words[0]);
    const head = place ? `${words[0]} ${words[1]}` : words[0];
    if (head.length <= maxLen) return head;
    if (place) {
      // New England Revolution at 10 → Revolution, never "New".
      const tail = words.slice(2).join(" ");
      if (tail && tail.length <= maxLen) return tail;
    }
    return `${head.slice(0, maxLen - 1)}…`;
  }

  function shortName(name) {
    return shortTeamName(name, 14) || String(name || "");
  }

  // scope: "live" (default) | "upcoming" | "finished" | "all"
  function flatLiveMatches(filter, scope = "live") {
    if (!state.live) return [];
    let leagues = state.live.leagues || [];
    if (filter instanceof Set) {
      leagues = leagues.filter((g) => filter.has(g.slug));
    }
    const rows = [];
    for (const g of leagues) {
      for (const m of g.matches || []) {
        if (!matchInScope(m, scope)) continue;
        rows.push({ ...m, league_name: g.name, league_chiclet: g.chiclet, league_slug: g.slug });
      }
    }
    if (scope === "finished") {
      // Most recent full-time first.
      rows.sort((a, b) => String(b.start || "").localeCompare(String(a.start || "")) || a.home.localeCompare(b.home));
    } else if (scope === "upcoming") {
      rows.sort((a, b) => String(a.start || "").localeCompare(String(b.start || "")) || a.home.localeCompare(b.home));
    }
    return rows;
  }

  function scopeCount(c, scope) {
    // Same rows the grid shows — never the server slate totals (those mix in
    // yesterday's leftovers and ESPN `in` games that have already finished).
    return flatLiveMatches(new Set([c.slug]), scope).length;
  }

  function scopeNoun(scope, n) {
    if (scope === "finished") return n === 1 ? "finished game" : "finished games";
    if (scope === "upcoming") return n === 1 ? "upcoming kickoff" : "upcoming kickoffs";
    return n === 1 ? "live game" : "live games";
  }

  function toggleLeagueFilter(filter, slug) {
    const next = filter instanceof Set ? new Set(filter) : new Set();
    if (next.has(slug)) next.delete(slug);
    else next.add(slug);
    return next.size ? next : null;
  }

  function pruneLeagueFilter(filter, scope) {
    if (!(filter instanceof Set) || !state.live) return filter;
    const alive = new Set(
      (state.live.chiclets || []).filter((c) => scopeCount(c, scope)).map((c) => c.slug)
    );
    const next = new Set([...filter].filter((slug) => alive.has(slug)));
    return next.size ? next : null;
  }

  function renderLeagueChiclets(rowEl, filterKey, onChange, scope = "live") {
    const row = $(rowEl);
    row.innerHTML = "";
    if (!state.live) return;

    const filter = state[filterKey];
    const total = flatLiveMatches(null, scope).length;
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "chiclet" + (filter == null ? " on" : "");
    allBtn.setAttribute("aria-pressed", filter == null ? "true" : "false");
    allBtn.title = `Show every league · ${total} ${scopeNoun(scope, total)}`;
    allBtn.innerHTML = `<span class="chiclet-label">ALL</span><span class="chiclet-count">${total}</span>`;
    allBtn.addEventListener("click", () => {
      state[filterKey] = null;
      onChange();
    });
    row.appendChild(allBtn);

    for (const c of state.live.chiclets || []) {
      const btn = document.createElement("button");
      btn.type = "button";
      const n = scopeCount(c, scope);
      const active = filter instanceof Set && filter.has(c.slug);
      btn.className = "chiclet" + (active ? " on" : "") + (!n ? " dim" : "");
      btn.disabled = !n && !active;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.title = active
        ? `Remove ${c.label} from the filter · ${n} ${scopeNoun(scope, n)}`
        : `Add ${c.label} to the filter · ${n} ${scopeNoun(scope, n)}`;
      btn.innerHTML = `<span class="chiclet-label">${c.label}</span><span class="chiclet-count">${n}</span>`;
      btn.addEventListener("click", () => {
        if (!n && !active) return;
        state[filterKey] = toggleLeagueFilter(state[filterKey], c.slug);
        onChange();
      });
      row.appendChild(btn);
    }
  }

  function renderMatchChiclets(gridEl, filter, selected, onSelect, opts = {}) {
    const grid = $(gridEl);
    const scope = opts.scope || "live";
    const rows = flatLiveMatches(filter, scope);
    const withTimeline = !!opts.withTimeline;
    const soft = !!opts.soft;

    // Never rebuild the list mid-drag — moving a <button> during HTML5 DnD (or a
    // live poll) cancels the gesture and the card snaps back.
    if (state.chicletDrag) {
      if (soft) softPatchLiveChiclets(grid, rows, selected, onSelect, opts);
      return;
    }

    if (soft && softPatchLiveChiclets(grid, rows, selected, onSelect, opts)) {
      return;
    }

    grid.innerHTML = "";
    if (!rows.length) {
      const empty =
        scope === "finished"
          ? "No finished matches yet today — full-time chiclets land here after the whistle."
          : scope === "upcoming"
            ? "No upcoming kickoffs left today — they move to Live at kickoff."
            : "No live matches right now — chiclets light up at kickoff.";
      grid.innerHTML = `<p class="lede empty-live">${empty}</p>`;
      return;
    }

    if (withTimeline) {
      // Flat, user-orderable list — each chiclet carries its own league tag.
      // Finished / upcoming keep kickoff order rather than the drag order.
      const wrap = document.createElement("div");
      wrap.className = "match-chiclet-row match-chiclet-row-tl";
      const ordered = scope === "live" ? orderRows(rows) : rows;
      for (const m of ordered) {
        const btn = buildMatchChicletButton(m, selected, onSelect, withTimeline);
        if (scope === "live") makeChicletDraggable(btn, wrap);
        wrap.appendChild(btn);
        if (isUpcomingMatch(m)) {
          // Nothing to chart until kickoff.
        } else if (isFinishedMatch(m)) {
          // Dozens of full-time games × a dozen play pages each — only fetch what's on screen.
          lazyLoadTimeline(m, btn);
        } else {
          loadMatchTimeline(m, btn.querySelector(".mc-timeline"), btn.querySelector(".mc-xg"), {
            preferCache: true,
          });
        }
      }
      if (scope === "live") paintChicletMoveButtons(wrap);
      grid.appendChild(wrap);
      return;
    }

    const byLeague = new Map();
    for (const m of rows) {
      const key = m.league_slug;
      if (!byLeague.has(key)) byLeague.set(key, { name: m.league_name, chiclet: m.league_chiclet, matches: [] });
      byLeague.get(key).matches.push(m);
    }

    for (const [slug, group] of byLeague) {
      const groupKey = `group:league:${slug}`;
      const block = document.createElement("div");
      block.className = "match-chiclet-league";
      block.dataset.groupKey = groupKey;
      block.innerHTML = `<div class="match-chiclet-league-label" role="button" tabindex="0" title="Collapse or expand this league"><span class="league-chiclet-tag">${escapeHtml(group.chiclet)}</span> ${escapeHtml(group.name)} <span class="league-count">${group.matches.length}</span>${collapseToggleHtml(groupKey)}</div>`;
      const wrap = document.createElement("div");
      wrap.className = "match-chiclet-row";
      for (const m of group.matches) {
        const btn = buildMatchChicletButton(m, selected, onSelect, withTimeline);
        wrap.appendChild(btn);
      }
      block.appendChild(wrap);
      bindGroupCollapse(block, groupKey);
      grid.appendChild(block);
    }
  }

  let timelineObserver = null;

  function lazyLoadTimeline(m, btn) {
    const load = () =>
      loadMatchTimeline(m, btn.querySelector(".mc-timeline"), btn.querySelector(".mc-xg"), {
        preferCache: true,
      });
    if (state.timelines?.[m.event_id] || typeof IntersectionObserver === "undefined") {
      load();
      return;
    }
    if (!timelineObserver) {
      timelineObserver = new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            timelineObserver.unobserve(entry.target);
            const fn = entry.target.__lazyTimeline;
            if (fn) {
              entry.target.__lazyTimeline = null;
              fn();
            }
          }
        },
        { rootMargin: "300px 0px" }
      );
    }
    btn.__lazyTimeline = load;
    timelineObserver.observe(btn);
  }

  // One slot per drag, in the direction the pointer moved. A tall card's
  // bottom used to hang over the next chiclet, so dragging up still resolved
  // as a move down.
  function chicletDragStep(index, count, dy) {
    const SWAP = 28;
    if (dy <= -SWAP && index > 0) return index - 1;
    if (dy >= SWAP && index < count - 1) return index + 1;
    return index;
  }

  function placeChicletAtY(wrap, card, clientY) {
    const cards = [...wrap.querySelectorAll(".match-chiclet")];
    const index = cards.indexOf(card);
    if (index < 0) return;
    const next = chicletDragStep(index, cards.length, clientY - (card.__dragOriginY ?? clientY));
    if (next === index) return;
    const target = cards[next];
    if (next < index) {
      wrap.insertBefore(card, target);
      return;
    }
    const after = target.nextElementSibling;
    if (after) wrap.insertBefore(card, after);
    else wrap.appendChild(card);
  }

  // ▲ ⠿ ▼ in the chiclet's top-left corner. The arrows are the sure way to
  // move a card: one click, one slot, no gesture to get right. The grip is the
  // touch handle for a drag.
  function chicletMoveHtml() {
    return (
      `<span class="mc-move">` +
      `<span class="mc-move-btn up" role="button" tabindex="0" data-move="-1" title="Move this chiclet up one" aria-label="Move up">▲</span>` +
      `<span class="mc-grip" title="Drag to reorder" aria-hidden="true">⠿</span>` +
      `<span class="mc-move-btn down" role="button" tabindex="0" data-move="1" title="Move this chiclet down one" aria-label="Move down">▼</span>` +
      `</span>`
    );
  }

  // Move a live chiclet one slot and keep it where the eye was. The list is
  // re-laid, so scroll by however far the card jumped and it stays put on screen.
  function moveChiclet(btn, dir) {
    const wrap = btn?.parentElement;
    if (!wrap || !dir) return false;
    const cards = [...wrap.querySelectorAll(":scope > .match-chiclet")];
    const index = cards.indexOf(btn);
    const next = index + (dir < 0 ? -1 : 1);
    if (index < 0 || next < 0 || next >= cards.length) return false;
    const wasTop = btn.getBoundingClientRect().top;
    const target = cards[next];
    if (dir < 0) wrap.insertBefore(btn, target);
    else if (target.nextElementSibling) wrap.insertBefore(btn, target.nextElementSibling);
    else wrap.appendChild(btn);
    persistChicletOrder(
      [...wrap.querySelectorAll(".match-chiclet[data-event-id]")].map((el) => String(el.dataset.eventId))
    );
    const scroller = document.scrollingElement || document.documentElement;
    scroller.scrollBy(0, btn.getBoundingClientRect().top - wasTop);
    paintChicletMoveButtons(wrap);
    return true;
  }

  // The first card cannot go up and the last cannot go down.
  function paintChicletMoveButtons(wrap) {
    if (!wrap) return;
    const cards = [...wrap.querySelectorAll(":scope > .match-chiclet")];
    cards.forEach((card, i) => {
      card.querySelector(".mc-move-btn.up")?.classList.toggle("off", i === 0);
      card.querySelector(".mc-move-btn.down")?.classList.toggle("off", i === cards.length - 1);
    });
  }

  function bindChicletMove(btn) {
    btn.querySelectorAll(".mc-move-btn").forEach((el) => {
      if (el.dataset.bound === "1") return;
      el.dataset.bound = "1";
      const go = (e) => {
        e.preventDefault();
        e.stopPropagation();
        btn.__suppressClick = false;
        moveChiclet(btn, Number(el.dataset.move) || 0);
      };
      // Mouse presses would otherwise start a drag of the whole card.
      el.addEventListener("pointerdown", (e) => e.stopPropagation());
      el.addEventListener("click", go);
      el.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") go(e);
      });
    });
  }

  function makeChicletDraggable(btn, wrap) {
    // Pointer drag — HTML5 DnD on <button> (and on SVG children) is unreliable:
    // Firefox never starts the drag, and Chromium often cancels it the moment
    // insertBefore moves the drag source. A mouse drag anywhere on the card
    // reorders it. A finger swipe on the card scrolls; a finger on the ⠿ grip
    // drags at once — a hold-then-drag was lost whenever the finger moved
    // first, which on a phone is always.
    const MOVE_PX = 6;
    let pointerId = null;
    let originX = 0;
    let originY = 0;
    let lastY = 0;
    let dragging = false;
    let pointerType = "mouse";
    let captured = false;
    let listening = false;
    let homeTop = 0;
    let scrollLock = null;

    const persistOrder = () => {
      persistChicletOrder(
        [...wrap.querySelectorAll(".match-chiclet[data-event-id]")].map((el) => String(el.dataset.eventId))
      );
    };

    const capturePointer = () => {
      if (captured || pointerId == null) return;
      try {
        btn.setPointerCapture(pointerId);
        captured = true;
      } catch (err) {
        /* capture is optional — window listeners still finish the gesture */
      }
    };

    // The page must not scroll while the card is held. Dragging toward the
    // top of the window was auto-scrolling the list downward, so the chiclet
    // went down with the page instead of up with the pointer.
    const lockPage = () => {
      const scroller = document.scrollingElement || document.documentElement;
      scrollLock = scroller.scrollTop;
      document.documentElement.style.overflow = "hidden";
      document.body.style.overflow = "hidden";
    };

    const unlockPage = () => {
      document.documentElement.style.overflow = "";
      document.body.style.overflow = "";
      if (scrollLock != null) {
        const scroller = document.scrollingElement || document.documentElement;
        scroller.scrollTop = scrollLock;
      }
      scrollLock = null;
    };

    const follow = (clientY) => {
      if (scrollLock != null) {
        const scroller = document.scrollingElement || document.documentElement;
        if (scroller.scrollTop !== scrollLock) scroller.scrollTop = scrollLock;
      }
      btn.style.transform = `translateY(${clientY - originY}px)`;
    };

    const startDrag = () => {
      if (dragging || pointerId == null) return;
      dragging = true;
      state.chicletDrag = true;
      btn.__suppressClick = true;
      const rect = btn.getBoundingClientRect();
      homeTop = rect.top;
      btn.__dragOriginY = originY;
      lockPage();
      btn.classList.add("dragging");
      btn.style.transition = "none";
      btn.style.zIndex = "40";
      capturePointer();
    };

    const settle = (commit) => {
      const visualTop = homeTop + (lastY - originY);
      const before = [...wrap.querySelectorAll(".match-chiclet")].map((el) => el.dataset.eventId).join();
      unlockPage();
      if (commit) placeChicletAtY(wrap, btn, lastY);
      const moved = [...wrap.querySelectorAll(".match-chiclet")].map((el) => el.dataset.eventId).join() !== before;
      // Keep transition off until the new layout position is measured.
      // Otherwise the card animates away from the cursor and the scroll
      // correction aims at the wrong place.
      btn.style.transition = "none";
      btn.style.transform = "";
      if (moved) {
        const laid = btn.getBoundingClientRect().top;
        scrollPage(laid - visualTop);
        persistOrder();
        paintChicletMoveButtons(wrap);
      }
      btn.classList.remove("dragging");
      btn.style.transition = "";
      btn.style.zIndex = "";
      state.chicletDrag = false;
    };

    const stopDrag = (commit) => {
      if (listening) {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        listening = false;
      }
      if (captured) {
        try {
          btn.releasePointerCapture(pointerId);
        } catch (err) {
          /* already released */
        }
      }
      if (dragging) settle(commit);
      dragging = false;
      captured = false;
      pointerId = null;
      btn.__dragOriginY = null;
    };

    const scrollPage = (dy) => {
      if (!dy) return;
      const scroller = document.scrollingElement || document.documentElement;
      scroller.scrollBy(0, dy);
    };

    const onMove = (e) => {
      if (e.pointerId !== pointerId) return;
      const dx = e.clientX - originX;
      const dy = e.clientY - originY;
      if (!dragging) {
        if (Math.hypot(dx, dy) < MOVE_PX) return;
        startDrag();
      }
      e.preventDefault();
      lastY = e.clientY;
      follow(e.clientY);
    };

    const onUp = (e) => {
      if (pointerId != null && e.pointerId !== pointerId) return;
      stopDrag(dragging);
    };

    btn.addEventListener("pointerdown", (e) => {
      if (e.isPrimary === false) return;
      if (e.pointerType === "mouse" && e.button !== 0) return;
      if (e.target.closest(".mc-collapse") || e.target.closest(".mc-move-btn")) return;
      const onGrip = !!e.target.closest(".mc-grip");
      // A finger swipe on the card scrolls (touch-action: pan-y); only the grip
      // (touch-action: none) takes a touch drag. A mouse drag reorders from
      // anywhere on the card — the grip alone is too easy to miss, and it sits
      // on the top edge, so an upward drag leaves the button immediately.
      if (!onGrip && e.pointerType !== "mouse") return;
      pointerType = e.pointerType || "mouse";
      pointerId = e.pointerId;
      originX = e.clientX;
      originY = e.clientY;
      lastY = e.clientY;
      dragging = false;
      captured = false;
      btn.__dragOriginY = null;
      // Listen on the window, and capture before the cursor moves. A listener
      // on the card itself goes silent the moment the pointer crosses onto the
      // chiclet above, which is exactly an upward drag.
      if (!listening) {
        window.addEventListener("pointermove", onMove, { passive: false });
        window.addEventListener("pointerup", onUp);
        window.addEventListener("pointercancel", onUp);
        listening = true;
      }
      capturePointer();
    });
  }

  // —— Goal categories ——
  //
  // Every goal in the timeline carries a category from the play-by-play
  // (server: classify_goal) and a one-line reason. The archive gives each
  // league how rare each kind is — the share of games that saw one.

  const GOAL_CATS = {
    team: { icon: "🎯", label: "team goal", short: "team", help: "a passing move, or a plain assist with nothing given away" },
    mistake: { icon: "🎁", label: "defensive mistake", short: "gift", help: "the defending side lost the ball in its own third and the shot came within a pass" },
    solo: { icon: "⚡", label: "solo goal", short: "solo", help: "the scorer beat a man or carried the ball 25m+ to the shot" },
    screamer: { icon: "🚀", label: "screamer", short: "screamer", help: "from 25+ yards, or a long-range strike worth almost no xG" },
    set_piece: { icon: "📐", label: "set piece", short: "set piece", help: "from a corner, a throw-in or a worked free kick" },
    free_kick: { icon: "🦵", label: "direct free kick", short: "free kick", help: "struck straight in from a free kick" },
    counter: { icon: "🏃", label: "counter-attack", short: "counter", help: "a fast break the other way" },
    penalty: { icon: "⚪", label: "penalty", short: "pen", help: "from the spot" },
    own_goal: { icon: "🙈", label: "own goal", short: "OG", help: "put into his own net" },
    scramble: { icon: "🌪", label: "scramble", short: "scramble", help: "a loose ball in the box, no clear read" },
  };
  const GOAL_CAT_ORDER = Object.keys(GOAL_CATS);
  // Rarity needs this many archived games in the league before it is quoted.
  const GOAL_MIX_MIN_GAMES = 10;
  const GOALS_HELP =
    "⚽ goals — how each club's goals have come about this season, from the play-by-play of every archived game: scored on the left of each side, conceded on the right. 🎯 team move · 🎁 defensive mistake · ⚡ solo · 🚀 screamer · 📐 set piece · 🦵 direct free kick · 🏃 counter · ⚪ penalty · 🙈 own goal · 🌪 scramble. The tag is the kind that stands out most against the league's mix (needs 2+ goals of it).";

  function goalCat(cat) {
    return GOAL_CATS[cat] || { icon: "⚽", label: String(cat || "goal"), short: String(cat || "goal"), help: "" };
  }

  // How often this league sees a goal of this kind, or null when the archive is thin.
  function goalRarity(cat, leagueSlug) {
    const league = state.clinical?.leagues?.[leagueSlug];
    const mix = league?.goal_mix;
    if (!mix || !(Number(mix.games) >= GOAL_MIX_MIN_GAMES)) return null;
    const c = mix.categories?.[cat];
    const games = Number(mix.games);
    const label = league.label || leagueSlug;
    if (!c || !c.goals) {
      return { pct: 0, share: 0, games, rare: true, text: `first in ${games} ${label} games`, long: `the first of its kind in ${games} archived ${label} games` };
    }
    const pct = Number(c.game_pct) || 0;
    const oneIn = pct > 0 ? Math.max(2, Math.round(100 / pct)) : null;
    const text = pct >= 50 ? `${pct}% of games` : oneIn ? `1 in ${oneIn} games` : `${pct}% of games`;
    return {
      pct,
      share: Number(c.share_pct) || 0,
      games,
      rare: pct < 50,
      text,
      long: `${c.share_pct}% of ${label} goals, seen in ${pct}% of games (${text}, ${games} archived)`,
    };
  }

  function goalTagTitle(r, leagueSlug) {
    const cat = goalCat(r.category);
    const bits = [`${cat.label}${r.reason ? `: ${r.reason}` : ""}`];
    if (cat.help) bits.push(cat.help);
    const rarity = goalRarity(r.category, leagueSlug);
    if (rarity) bits.push(rarity.long);
    return bits.join(" · ");
  }

  // The category chip after a scorer's name, with the rarity when the kind is uncommon.
  function goalTagHtml(r, leagueSlug) {
    if (!r?.category) return "";
    const cat = goalCat(r.category);
    const rarity = goalRarity(r.category, leagueSlug);
    const rare = rarity && rarity.rare ? ` <span class="mc-bl-rare">${escapeHtml(rarity.text)}</span>` : "";
    return ` <span class="mc-bl-tag cat cat-${escapeHtml(r.category)}" title="${escapeHtml(goalTagTitle(r, leagueSlug))}">${cat.icon} ${escapeHtml(cat.short)}</span>${rare}`;
  }

  // "how this game's goals came": each kind once with its count and the league rarity.
  function chicletGoalMixHtml(tl, m) {
    const goals = (tl?.bulletin || []).filter((r) => r.category && (r.kind === "goal" || r.kind === "own_goal"));
    if (!goals.length) return "";
    const counts = {};
    for (const g of goals) counts[g.category] = (counts[g.category] || 0) + 1;
    const items = GOAL_CAT_ORDER.filter((c) => counts[c]).map((c) => {
      const cat = goalCat(c);
      const rarity = goalRarity(c, m?.league_slug);
      const who = goals
        .filter((g) => g.category === c)
        .map((g) => `${g.minute}' ${g.player || cat.label}${g.reason ? ` — ${g.reason}` : ""}`)
        .join("; ");
      const title = `${cat.label} ×${counts[c]}: ${who}${rarity ? ` · ${rarity.long}` : ""}`;
      const rare = rarity && rarity.rare ? `<i>${escapeHtml(rarity.text)}</i>` : "";
      return `<span class="mc-gm-item cat-${escapeHtml(c)}" title="${escapeHtml(title)}">${cat.icon} ${escapeHtml(cat.short)}${counts[c] > 1 ? ` ×${counts[c]}` : ""}${rare}</span>`;
    });
    return `<span class="mc-goalmix"><span class="mc-gm-label" title="${escapeHtml(GOALS_HELP)}">⚽ how</span>${items.join("")}</span>`;
  }

  // One club's season mix, scored and conceded, as compact chips with the standout kind tagged.
  function goalMixSideHtml(m, side) {
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const mix = row?.goal_mix;
    const leagueMix = row?._league?.goal_mix;
    const tagged = Number(mix?.games) || 0;
    if (!row || !tagged || (!mix.scored_total && !mix.conceded_total)) {
      const why = !row
        ? `${name}: no finished games archived yet`
        : !tagged
          ? `${name}: the archived goals are not categorised yet — the backfill is reading the play-by-play`
          : `${name}: no goals either way in ${tagged} tagged game${tagged === 1 ? "" : "s"}`;
      return `<span class="mc-power-side mc-gm-side ${side} none" title="${escapeHtml(why)}"><b class="mc-power-num">—</b></span>`;
    }
    const describe = (counts, total) =>
      GOAL_CAT_ORDER.filter((c) => counts[c])
        .sort((a, b) => counts[b] - counts[a])
        .map((c) => `${counts[c]} ${goalCat(c).label}${counts[c] === 1 ? "" : "s"}`)
        .join(", ") || `none in ${total} goals`;
    // Every kind with its count, biggest first, over a bar split in the same proportions.
    const chip = (dir, counts, total) => {
      const kinds = GOAL_CAT_ORDER.filter((c) => counts[c]).sort((a, b) => counts[b] - counts[a] || GOAL_CAT_ORDER.indexOf(a) - GOAL_CAT_ORDER.indexOf(b));
      const part = (c) => `${counts[c]} of ${total} ${dir}: ${goalCat(c).label}${counts[c] === 1 ? "" : "s"} (${Math.round((100 * counts[c]) / total)}%)`;
      const bar = kinds.map((c) => `<i class="cat-${escapeHtml(c)}" style="flex:${counts[c]}" title="${escapeHtml(part(c))}"></i>`).join("");
      const parts = kinds.map((c) => `<span class="cat-${escapeHtml(c)}" title="${escapeHtml(part(c))}">${goalCat(c).icon}${counts[c]}</span>`);
      return `<span class="mc-gm-g ${dir}"><em>${dir} ${total}</em>${total ? `<span class="mc-gm-bar">${bar}</span>` : ""}<b>${parts.join("") || "—"}</b></span>`;
    };
    // The tag: the kind whose share here beats the league's by the most, with at least two goals of it.
    let best = null;
    for (const [dir, counts, total] of [["scored", mix.scored, mix.scored_total], ["conceded", mix.conceded, mix.conceded_total]]) {
      if (!total) continue;
      for (const c of GOAL_CAT_ORDER) {
        const n = counts[c] || 0;
        if (n < 2) continue;
        const share = (100 * n) / total;
        const par = Number(leagueMix?.categories?.[c]?.share_pct) || 0;
        const gap = share - par;
        if (gap > 0 && (!best || gap > best.gap)) best = { dir, cat: c, n, total, share: Math.round(share), par, gap };
      }
    }
    const tagHtml = best
      ? `<span class="mc-power-tag cat-${escapeHtml(best.cat)}" title="${escapeHtml(`${best.n} of ${best.total} ${best.dir} were ${goalCat(best.cat).label}s (${best.share}%; league ${best.par}%)`)}">${goalCat(best.cat).icon} ${escapeHtml(goalCat(best.cat).short)} ${best.share}% ${best.dir === "scored" ? "GF" : "GA"}</span>`
      : "";
    const title =
      `${name} over ${tagged} tagged game${tagged === 1 ? "" : "s"}: scored ${mix.scored_total} — ${describe(mix.scored, mix.scored_total)}; ` +
      `conceded ${mix.conceded_total} — ${describe(mix.conceded, mix.conceded_total)}.` +
      (best ? ` Stands out: ${best.n} of ${best.total} ${best.dir} were ${goalCat(best.cat).label}s, ${best.share}% against the league's ${best.par}%.` : "");
    return `<span class="mc-power-side mc-gm-side ${side}${best ? ` ${best.dir}-${escapeHtml(best.cat)}` : ""}" title="${escapeHtml(title)}">${chip("scored", mix.scored, mix.scored_total)}${chip("conceded", mix.conceded, mix.conceded_total)}${tagHtml}</span>`;
  }

  function goalMixRowHtml(m) {
    return `${goalMixSideHtml(m, "home")}<span class="mc-power-label" title="${escapeHtml(GOALS_HELP)}">⚽ goals</span>${goalMixSideHtml(m, "away")}`;
  }

  // —— Goals allowed by kind: when each club last conceded each kind, and how often ——

  const ALLOWED_HELP =
    "Goals allowed by kind — for each kind of goal, when this club last conceded one (date, opponent, minute and scorer; hover for how it happened) and how often it does: 1 in N is the games it takes to concede one, with the count over the club's tagged games and the share of games with at least one. 'n ago' is how many games have passed since. Green concedes that kind 25%+ less often than a typical club in the league, amber 25%+ more (needs 3+ games). Kinds neither club has conceded are listed at the foot.";
  const ALLOWED_MIN_GAMES_FOR_TONE = 3;

  function allowedDateText(iso) {
    if (!iso) return "—";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(iso).slice(0, 10);
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function allowedAgoText(since) {
    if (since == null) return "";
    if (since === 0) return "last game";
    return `${since} game${since === 1 ? "" : "s"} ago`;
  }

  // Lower than the league's rate for this kind is good for a defence.
  function allowedTone(row, par, games) {
    if (!row || !par || games < ALLOWED_MIN_GAMES_FOR_TONE || !(Number(par.per_game) > 0)) return "";
    const rel = Number(row.per_game) / Number(par.per_game);
    if (!Number.isFinite(rel)) return "";
    if (rel <= 0.75) return " up";
    if (rel >= 1.25) return " down";
    return "";
  }

  function allowedLastCellHtml(cat, row, name, games) {
    const label = goalCat(cat).label;
    if (!row || !games) {
      return `<span class="mc-box-cell none" title="${escapeHtml(`${name}: no tagged games yet`)}"><b>–</b><small>no games</small></span>`;
    }
    if (!row.n || !row.last) {
      return `<span class="mc-box-cell none mc-al-never" title="${escapeHtml(`${name} has not conceded a ${label} in ${games} tagged game${games === 1 ? "" : "s"}`)}"><b>never</b><small>in ${games} g</small></span>`;
    }
    const l = row.last;
    const where = l.venue === "away" ? "@" : "v";
    const opp = shortTeamName(l.opponent, 9) || l.opponent || "—";
    const score = l.venue === "away" ? `${l.ga}–${l.gf}` : `${l.gf}–${l.ga}`;
    const who = l.player ? ` ${l.player}` : "";
    const tip = `${name} last conceded a ${label} on ${allowedDateText(l.start)} ${where} ${l.opponent} (${score}): ${l.minute}'${who}${l.reason ? ` — ${l.reason}` : ""}. ${allowedAgoText(row.games_since).replace(/^./, (c) => c.toUpperCase())}.`;
    return `<span class="mc-box-cell mc-al-last" title="${escapeHtml(tip)}"><b>${escapeHtml(allowedDateText(l.start))}</b><small>${escapeHtml(`${where} ${opp} ${l.minute}'`)}</small><i class="mc-box-rank${row.games_since === 0 ? "" : " mc-al-ago"}">${escapeHtml(row.games_since === 0 ? "last g" : `${row.games_since} ago`)}</i></span>`;
  }

  function allowedRateCellHtml(cat, row, name, games, par) {
    const label = goalCat(cat).label;
    if (!row || !games) {
      return `<span class="mc-box-cell none" title="${escapeHtml(`${name}: no tagged games yet`)}"><b>–</b><small>no games</small></span>`;
    }
    const parText = par && Number(par.per_game) > 0 ? ` · league ${Number(par.per_game).toFixed(2)} per game (1 in ${par.every})` : "";
    if (!row.n) {
      return `<span class="mc-box-cell mc-al-rate${allowedTone(row, par, games)}" title="${escapeHtml(`${name}: 0 ${label}s conceded in ${games} game${games === 1 ? "" : "s"}${parText}`)}"><b>0</b><small>0/${games} g</small></span>`;
    }
    const tip = `${name} concedes a ${label} every ${row.every} games: ${row.n} in ${games} game${games === 1 ? "" : "s"}, ${Number(row.per_game).toFixed(2)} per game, in ${row.game_pct}% of games${parText}`;
    return `<span class="mc-box-cell mc-al-rate${allowedTone(row, par, games)}" title="${escapeHtml(tip)}"><b>1 in ${row.every}</b><small>${row.n}/${games} g · ${row.game_pct}%</small></span>`;
  }

  function allowedTableHtml(m) {
    if (!m || !state.clinical) return "";
    const sides = ["home", "away"].map((side) => {
      const name = side === "home" ? m.home : m.away;
      const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
      return { side, name, row, allowed: row?.allowed_by_kind || null };
    });
    if (!sides.some((s) => s.allowed && s.allowed.games)) return "";
    const league = sides.find((s) => s.row)?.row?._league || state.clinical?.leagues?.[m.league_slug] || null;
    const par = league?.par_allowed_by_kind;
    const shown = GOAL_CAT_ORDER.filter((cat) => sides.some((s) => (s.allowed?.kinds?.[cat]?.n || 0) > 0));
    const never = GOAL_CAT_ORDER.filter((cat) => !shown.includes(cat));
    const head = sides
      .map(
        (s) =>
          `<span class="mc-box-group mc-al-team ${s.side}" title="${escapeHtml(`${s.name}: ${s.allowed?.total ?? 0} goals conceded over ${s.allowed?.games ?? 0} tagged games`)}">${escapeHtml(shortName(s.name))}<small>${s.allowed ? `${s.allowed.total} in ${s.allowed.games} g` : "—"}</small></span>`,
      )
      .join("");
    const rows = shown
      .map((cat) => {
        const c = goalCat(cat);
        const kind = `<span class="mc-al-kind cat-${escapeHtml(cat)}" title="${escapeHtml(`${c.label}: ${c.help}`)}">${c.icon} ${escapeHtml(c.short)}</span>`;
        const cells = sides
          .map((s) => {
            const games = s.allowed?.games || 0;
            const row = s.allowed?.kinds?.[cat] || null;
            return allowedLastCellHtml(cat, row, s.name, games) + allowedRateCellHtml(cat, row, s.name, games, par?.kinds?.[cat]);
          })
          .join("");
        return kind + cells;
      })
      .join("");
    const foot = never.length
      ? `<span class="mc-al-never-line" title="${escapeHtml(`Neither club has conceded one of these in its tagged games: ${never.map((c) => goalCat(c).label).join(", ")}`)}">never allowed by either: ${never.map((c) => `<span class="cat-${escapeHtml(c)}">${goalCat(c).icon} ${escapeHtml(goalCat(c).short)}</span>`).join(" ")}</span>`
      : "";
    const key = `<small>last · 1 in N games</small>`;
    return `<span class="mc-box-head"><span class="mc-box-rate-label" title="${escapeHtml(ALLOWED_HELP)}">goals allowed by kind</span><span class="mc-box-key">${key}</span></span>
      <span class="mc-box-grid mc-al-grid">
        <span></span>
        ${head}
        <span></span>
        <span class="mc-box-h">Last</span><span class="mc-box-h">How often</span>
        <span class="mc-box-h">Last</span><span class="mc-box-h">How often</span>
        ${rows}
      </span>${foot}`;
  }

  function paintAllowedTables() {
    document.querySelectorAll(".mc-allowed[data-allowed-for]").forEach((el) => {
      const card = el.closest(".match-chiclet");
      const m = card?.__match;
      if (!m) return;
      const html = allowedTableHtml(m);
      if (el.__html === html) return;
      el.__html = html;
      el.innerHTML = html;
    });
  }

  function chicletBulletinHtml(tl, m) {
    const rows = tl?.bulletin || [];
    if (!rows.length) return "";
    const leagueSlug = m?.league_slug || tl?.league_slug;
    const line = (r) => {
      const clock = escapeHtml(r.clock || `${r.minute}'`);
      if (r.kind === "sub") {
        const on = escapeHtml(r.player_on || r.player || "sub");
        const off = r.player_off
          ? ` <span class="mc-bl-arrow">←</span> ${escapeHtml(r.player_off)}`
          : "";
        return `<div class="mc-bl-row sub"><span class="mc-bl-min">${clock}</span><span class="mc-bl-who">${on}${off}</span></div>`;
      }
      if (r.kind === "red") {
        const name = escapeHtml(r.player || "Red card");
        const tag = r.second_yellow
          ? ` <span class="mc-bl-tag red">2Y</span>`
          : ` <span class="mc-bl-tag red">🟥</span>`;
        return `<div class="mc-bl-row red"><span class="mc-bl-min">${clock}</span><span class="mc-bl-who">${name}${tag}</span></div>`;
      }
      if (r.kind === "disallowed") {
        const name = escapeHtml(r.player || "Goal");
        return `<div class="mc-bl-row disallowed" title="${escapeHtml(r.text || "Goal ruled out after a VAR review")}"><span class="mc-bl-min">${clock}</span><span class="mc-bl-who mc-bl-goal"><span class="mc-bl-name"><s>${name}</s></span> <span class="mc-bl-tag var">VAR ✕</span></span></div>`;
      }
      const name = escapeHtml(r.player || (r.kind === "own_goal" ? "Own goal" : "Goal"));
      // The category chip covers own goals and penalties too; the old OG / P marks
      // stay for timelines archived before goals were categorised.
      const tag = r.category
        ? goalTagHtml(r, leagueSlug)
        : r.kind === "own_goal"
          ? ` <span class="mc-bl-tag og">OG</span>`
          : r.penalty
            ? ` <span class="mc-bl-tag pen">P</span>`
            : "";
      // The name gives way first on a narrow card; the tag stays in view.
      return `<div class="mc-bl-row ${r.kind === "own_goal" ? "og" : "goal"}"><span class="mc-bl-min">${clock}</span><span class="mc-bl-who mc-bl-goal"><span class="mc-bl-name">${name}</span>${tag}</span></div>`;
    };
    const col = (side) => {
      const items = rows.filter((r) => r.team === side);
      return `<div class="mc-bulletin-col ${side}">${items.map(line).join("")}</div>`;
    };
    return `${col("home")}${col("away")}`;
  }

  // ---------------------------------------------------------------------------
  // Clinical power — goals per 100 xG from the finished-match archive, ranked by league
  // ---------------------------------------------------------------------------

  function teamKey(name) {
    return String(name || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .trim();
  }

  function clinicalFor(leagueSlug, teamId, name) {
    const league = state.clinical?.leagues?.[leagueSlug];
    if (!league) return null;
    const rows = league.teams || [];
    const id = teamId ? String(teamId) : "";
    const byId = id ? rows.find((r) => String(r.team_id || "") === id) : null;
    if (byId) return { ...byId, _league: league };
    const key = teamKey(name);
    const byName = key ? rows.find((r) => r.key === key) : null;
    return byName ? { ...byName, _league: league } : null;
  }

  function clinicalTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for a clinical power`;
    const basis =
      row.basis === "xg"
        ? `${row.goals} goals from ${Number(row.xg).toFixed(2)} xG`
        : `${row.goals} goals from ${row.sot} on target (league par ${row._league?.par_conversion_pct || 0}%)`;
    const rank = row.rank ? `#${row.rank} of ${row._league?.teams_ranked || 0} in ${row._league?.label || row.league_chiclet}` : `unranked until ${state.clinical?.min_games || 2} games`;
    return `${row.team}: clinical power ${row.power} — ${basis} over ${row.games} game${row.games === 1 ? "" : "s"} · ${row.conversion_pct}% of shots on target scored · ${rank}. 100 = scores exactly what the chances were worth; above 100 is clinical, below is wasteful.`;
  }

  // One side (home or away) of a power row: number · rank · optional stat (with its own league place) · tag.
  // spec: { title(row, name), num(row), rank(row), tag(row) → {cls, text}, stat(row) → text|"", statRank(row) → n|null }
  function powerSideHtml(m, side, spec) {
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const title = escapeHtml(spec.title(row, name));
    if (!row) {
      return `<span class="mc-power-side ${side} none" title="${title}"><b class="mc-power-num">—</b></span>`;
    }
    const rankNo = spec.rank(row);
    const rank = rankNo ? `#${rankNo}/${row._league?.teams_ranked || "?"}` : `${row.games} game${row.games === 1 ? "" : "s"} · n/r`;
    const tag = spec.tag(row);
    const stat = spec.stat ? spec.stat(row) : "";
    const statRank = spec.statRank ? spec.statRank(row) : null;
    const statRankHtml = stat && statRank ? `<i class="mc-stat-rank">#${statRank}</i>` : "";
    const statHtml = stat ? `<span class="mc-power-stat">${escapeHtml(stat)}${statRankHtml}</span>` : "";
    return `<span class="mc-power-side ${side} ${tag.cls}" title="${title}"><b class="mc-power-num">${spec.num(row)}</b><span class="mc-power-rank">${rank}</span>${statHtml}<span class="mc-power-tag">${escapeHtml(tag.text)}</span></span>`;
  }

  const CLINICAL_SPEC = {
    title: clinicalTitle,
    num: (r) => r.power,
    rank: (r) => r.rank,
    tag: (r) => (r.clinical ? { cls: "clinical", text: "clinical" } : { cls: "wasteful", text: "wasteful" }),
  };

  function offenseTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for an offence power`;
    const par = row._league?.par_rates || {};
    const pg = (v, d = 1) => Number(v || 0).toFixed(d);
    const parts = [];
    if (row.basis === "xg") parts.push(`${pg(row.xg_per_game, 2)} xG created per game (league ${pg(par.xg, 2)})`);
    parts.push(`${pg(row.shots_per_game)} shots (league ${pg(par.shots)})`);
    parts.push(`${pg(row.sot_per_game)} on target (league ${pg(par.sot)})`);
    parts.push(`${pg(row.corners_per_game)} corners (league ${pg(par.corners)})`);
    parts.push(`${pg(row.goals_per_game, 2)} goals (league ${pg(par.goals, 2)})`);
    const n = row._league?.teams_ranked || 0;
    const rank = row.offense_rank
      ? `#${row.offense_rank} of ${n} in ${row._league?.label || row.league_chiclet}`
      : `unranked until ${state.clinical?.min_games || 2} games`;
    const scored = `${pg(row.scored_per_game, 2)} goals scored per game${row.scored_rank ? ` — #${row.scored_rank} of ${n} in the league` : ""}`;
    return `${row.team}: offence power ${row.offense_power} — ${parts.join(" · ")} over ${row.games} game${row.games === 1 ? "" : "s"} · ${rank}. Blend of chance creation, shot volume, pressure (corners) and goals vs the league; 50 = a league-typical attack, above 50 is potent, below is blunt. ${scored}.`;
  }

  const OFFENSE_SPEC = {
    title: offenseTitle,
    num: (r) => r.offense_power,
    rank: (r) => r.offense_rank,
    stat: (r) => `${Number(r.scored_per_game ?? r.goals_per_game ?? 0).toFixed(1)} scored/g`,
    statRank: (r) => r.scored_rank,
    tag: (r) => (r.potent ? { cls: "potent", text: "potent" } : { cls: "blunt", text: "blunt" }),
  };

  function defenseTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for a defence power`;
    const basis =
      row.basis === "xg"
        ? `allows ${Number(row.xga_per_game).toFixed(2)} xG per game (league ${Number(row._league?.par_xga_per_game || 0).toFixed(2)})`
        : `allows ${Number(row.sot_against_per_game).toFixed(1)} shots on target per game (league ${Number(row._league?.par_sot_against_per_game || 0).toFixed(1)})`;
    const n = row._league?.teams_ranked || 0;
    const rank = row.defense_rank
      ? `#${row.defense_rank} of ${n} in ${row._league?.label || row.league_chiclet}`
      : `unranked until ${state.clinical?.min_games || 2} games`;
    const conceded = `${Number(row.conceded_per_game).toFixed(2)} goals allowed per game${row.conceded_rank ? ` — #${row.conceded_rank} of ${n} in the league (fewest first)` : ""}`;
    return `${row.team}: defence power ${row.defense_power} — ${basis} over ${row.games} game${row.games === 1 ? "" : "s"} · ${rank}. 50 = allows the league's typical chances; above 50 is solid (fewer / worse chances allowed), below is leaky. ${conceded}.`;
  }

  const DEFENSE_SPEC = {
    title: defenseTitle,
    num: (r) => r.defense_power,
    rank: (r) => r.defense_rank,
    stat: (r) => `${Number(r.conceded_per_game || 0).toFixed(1)} allowed/g`,
    statRank: (r) => r.conceded_rank,
    tag: (r) => (r.solid ? { cls: "solid", text: "solid" } : { cls: "leaky", text: "leaky" }),
  };

  function formWords(row) {
    const recent = row.recent || [];
    if (!recent.length) return "no results yet";
    return recent
      .map((g) => `${g.letter} ${g.gf}-${g.ga} ${g.venue === "home" ? "v" : "@"} ${g.opponent}`)
      .join(", ");
  }

  function momentumTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for a momentum reading`;
    const n = (row.recent || []).length;
    const rank = row.momentum_rank
      ? `#${row.momentum_rank} of ${row._league?.teams_ranked || 0} in ${row._league?.label || row.league_chiclet}`
      : `unranked until ${state.clinical?.min_games || 2} games`;
    return `${row.team}: momentum ${row.momentum} — last ${n} result${n === 1 ? "" : "s"} (oldest → newest): ${formWords(row)} · ${row.recent_points} pts, ${row.recent_scored}-${row.recent_allowed} on aggregate · season ${Number(row.points_per_game).toFixed(2)} pts/game (league ${Number(row._league?.par_points_per_game || 0).toFixed(2)}) · ${rank}. Recent points per game weighted toward the newest result, vs the league's; 100 = par form, above is rising, below fading.`;
  }

  const MOMENTUM_SPEC = {
    title: momentumTitle,
    num: (r) => r.momentum,
    rank: (r) => r.momentum_rank,
    stat: (r) => (r.form ? r.form.split("").join(" ") : ""),
    tag: (r) => (r.rising ? { cls: "rising", text: "rising" } : { cls: "fading", text: "fading" }),
  };

  function potentialTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for a potential reading`;
    const par = row._league?.par_rates || {};
    const creation =
      row.basis === "xg"
        ? `creates ${Number(row.xg_per_game).toFixed(2)} xG per game (league ${Number(par.xg || 0).toFixed(2)}) and allows ${Number(row.xga_per_game).toFixed(2)} (league ${Number(row._league?.par_xga_per_game || 0).toFixed(2)})`
        : `${Number(row.sot_per_game).toFixed(1)} shots on target per game (league ${Number(par.sot || 0).toFixed(1)}) and allows ${Number(row.sot_against_per_game).toFixed(1)} (league ${Number(row._league?.par_sot_against_per_game || 0).toFixed(1)})`;
    const rank = row.potential_rank
      ? `#${row.potential_rank} of ${row._league?.teams_ranked || 0} in ${row._league?.label || row.league_chiclet}`
      : `unranked until ${state.clinical?.min_games || 2} games`;
    const gapWord =
      row.potential_tag === "upside"
        ? "results lag the underlying numbers — should improve"
        : row.potential_tag === "overachieving"
          ? "results are running ahead of the underlying numbers"
          : "results match the underlying numbers";
    return `${row.team}: potential ${row.potential} — ${creation} over ${row.games} game${row.games === 1 ? "" : "s"}; on actual goals (${Number(row.scored_per_game).toFixed(2)} scored, ${Number(row.conceded_per_game).toFixed(2)} allowed per game) the same index reads ${row.results_power}, so ${gapWord} · ${rank}. Underlying strength from chance quality both ways with finishing luck stripped out; 100 = a league-typical side.`;
  }

  const POTENTIAL_SPEC = {
    title: potentialTitle,
    num: (r) => r.potential,
    rank: (r) => r.potential_rank,
    stat: (r) => `results ${r.results_power}`,
    tag: (r) => ({ cls: r.potential_tag || "steady", text: r.potential_tag || "steady" }),
  };

  function cleanSheetTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for a clean-sheet count`;
    const n = (row.recent || []).length;
    const rank = row.clean_sheet_rank
      ? `#${row.clean_sheet_rank} of ${row._league?.teams_ranked || 0} in ${row._league?.label || row.league_chiclet}`
      : `unranked until ${state.clinical?.min_games || 2} games`;
    const shutouts = (row.recent || []).filter((g) => g.ga === 0).map((g) => `${g.gf}-0 ${g.venue === "home" ? "v" : "@"} ${g.opponent}`);
    const recentWords = n ? `${row.recent_clean_sheets} in the last ${n}${shutouts.length ? ` (${shutouts.join(", ")})` : ""}` : "no recent results";
    return `${row.team}: ${row.clean_sheets} clean sheet${row.clean_sheets === 1 ? "" : "s"} in ${row.games} game${row.games === 1 ? "" : "s"} (${row.clean_sheet_pct}%; league ${row._league?.par_clean_sheet_pct ?? 0}% of team-games) · ${recentWords} · ${rank}. Ranked by total, ties to the club that needed fewer games.`;
  }

  const CLEAN_SHEET_SPEC = {
    title: cleanSheetTitle,
    num: (r) => r.clean_sheets,
    rank: (r) => r.clean_sheet_rank,
    stat: (r) => {
      const n = (r.recent || []).length;
      return n ? `${r.recent_clean_sheets}/${n} last ${n}` : "";
    },
    tag: (r) => ({ cls: r.tight ? "tight" : "porous", text: `${r.clean_sheet_pct}%` }),
  };

  function ordinal(n) {
    const i = Number(n);
    if (!Number.isFinite(i)) return "";
    const v = i % 100;
    const suf = v >= 11 && v <= 13 ? "th" : { 1: "st", 2: "nd", 3: "rd" }[i % 10] || "th";
    return `${i}${suf}`;
  }

  function standingsFor(m, side) {
    const name = side === "home" ? m.home : m.away;
    const id = side === "home" ? m.home_id : m.away_id;
    const league = state.standings?.leagues?.[m.league_slug];
    if (!league) return null;
    const teams = league.teams || {};
    if (id && teams[String(id)]) return { ...teams[String(id)], _league: league };
    const key = teamKey(name);
    const hit = Object.values(teams).find((t) => teamKey(t.team) === key);
    return hit ? { ...hit, _league: league } : null;
  }

  function standingsTitle(row, name) {
    if (!row) return `${name}: no league table yet`;
    const n = row.group_n || row._league?.teams_n || 0;
    const place = row.rank != null ? `${ordinal(row.rank)} of ${n || "?"}` : "unranked";
    const group = row.group ? ` in ${row.group}` : "";
    const gd = Number(row.gd) > 0 ? `+${row.gd}` : String(row.gd ?? 0);
    const goals = row.gf != null ? ` · ${row.gf}–${row.ga} (${gd})` : "";
    const note = row.note ? ` · ${row.note}` : "";
    return `${row.team}: ${place}${group} · ${row.record} · ${row.points} pts${goals}${note}. Official ESPN table.`;
  }

  function standingsSideHtml(m, side) {
    const name = side === "home" ? m.home : m.away;
    const row = standingsFor(m, side);
    const title = escapeHtml(standingsTitle(row, name));
    if (!row || row.rank == null) {
      return `<span class="mc-power-side mc-table-side ${side} none" title="${title}"><b class="mc-power-num">—</b></span>`;
    }
    const n = row.group_n || row._league?.teams_n || "?";
    const group = row.group
      ? ` ${escapeHtml(String(row.group).replace(/ Conference$/i, "").replace(/ Phase.*$/i, ""))}`
      : "";
    return `<span class="mc-power-side mc-table-side ${side}" title="${title}"><b class="mc-power-num">#${row.rank}</b><span class="mc-power-rank">of ${n}${group}</span><span class="mc-power-stat">${escapeHtml(row.record)}</span><span class="mc-power-tag">${row.points} pts</span></span>`;
  }

  function standingsRowHtml(m) {
    return `${standingsSideHtml(m, "home")}<span class="mc-power-label" title="Official league table: position, win–draw–loss record and points.">📊 table</span>${standingsSideHtml(m, "away")}`;
  }

  // Compact #rank and W-D-L that sits beside the club's name on the scoreline.
  function teamStandingHtml(m, side) {
    const name = side === "home" ? m.home : m.away;
    const row = standingsFor(m, side);
    if (!row || row.rank == null) return "";
    const rec = row.record || `${row.wins}-${row.draws}-${row.losses}`;
    return `<span class="mc-standing" data-sig="${row.rank}|${escapeHtml(rec)}|${row.points}" title="${escapeHtml(standingsTitle(row, name))}"><b>#${row.rank}</b><span>${escapeHtml(rec)}</span></span>`;
  }

  function paintTeamStandings(btn) {
    const m = btn?.__match;
    if (!m) return;
    for (const side of ["home", "away"]) {
      const slot = btn.querySelector(`.mc-${side}`);
      const name = slot?.querySelector(".mc-name");
      if (!slot || !name) continue;
      const html = teamStandingHtml(m, side);
      const existing = slot.querySelector(".mc-standing");
      if (!html) {
        existing?.remove();
        continue;
      }
      const sig = html.match(/data-sig="([^"]*)"/)?.[1] || "";
      if (existing && existing.dataset.sig === sig) continue;
      if (existing) existing.outerHTML = html;
      else if (side === "home") name.insertAdjacentHTML("beforebegin", html);
      else name.insertAdjacentHTML("afterend", html);
    }
  }

  // ---------------------------------------------------------------------------
  // Expected goals this game, two reads. Each scales the league's goals per
  // team-game by this attack (over par) and the other side's defence (par over
  // it); 50 = par on every scale. So a 70 attack against a 40 defence in a
  // 1.4-goal league expects 1.4 × 1.4 × 1.25. "chances" reads the offence and
  // defence power rows (xG, shots, corners…); "results" reads goals actually
  // scored and conceded per game. When they disagree, one side has been
  // finishing (or keeping) far from what its chances were worth.
  // ---------------------------------------------------------------------------

  const XG_READS = [
    {
      id: "chances",
      attack: "offense_power",
      attackRank: "offense_rank",
      defence: "defense_power",
      defenceRank: "defense_rank",
      attackWord: "offence power",
      defenceWord: "defence power",
      attackAbbr: "off",
      defenceAbbr: "def",
      basis: "chance quality: the offence and defence power rows above (xG created and allowed, shots, corners), not the scoreline",
    },
    {
      id: "results",
      attack: "scoring_power",
      attackRank: "scoring_rank",
      defence: "stopping_power",
      defenceRank: "stopping_rank",
      attackWord: "scoring power",
      defenceWord: "stopping power",
      attackAbbr: "gf",
      defenceAbbr: "ga",
      basis: "results only: goals actually scored and conceded per game against the league's, shrunk toward par over two games",
    },
  ];

  function expectedGoalsPair(home, away, league, read = XG_READS[0]) {
    const par = Number(league?.par_power) || 50;
    const perGame = Number(league?.par_goals_per_game) || 0;
    const one = (attack, defence) => {
      if (!attack || !defence || !perGame) return null;
      if (attack[read.attack] == null || defence[read.defence] == null) return null;
      const att = Math.max(0, Number(attack[read.attack]) || 0) / par;
      const def = par / Math.max(1, Number(defence[read.defence]) || 0);
      return perGame * att * def;
    };
    return { home: one(home, away), away: one(away, home), par, perGame, read };
  }

  // favoured / underdog once the two reads are at least this far apart.
  const XG_EDGE = 0.3;

  function expectedEdge(mine, theirs) {
    if (mine == null || theirs == null) return "";
    if (mine - theirs >= XG_EDGE) return "favoured";
    if (theirs - mine >= XG_EDGE) return "underdog";
    return "even";
  }

  function expectedGoalsSideHtml(m, side, rows, pair) {
    const name = side === "home" ? m.home : m.away;
    const other = side === "home" ? "away" : "home";
    const own = rows[side];
    const opp = rows[other];
    const xg = pair[side];
    const league = state.clinical?.leagues?.[m.league_slug];
    const read = pair.read;
    if (xg == null || !own || !opp) {
      const why = `${name}: expected goals (${read.id}) need both clubs' ${read.attackWord} and ${read.defenceWord} — archived games for ${!own ? name : side === "home" ? m.away : m.home} are missing`;
      return `<span class="mc-power-side mc-xg-side ${read.id} ${side} none" title="${escapeHtml(why)}"><b class="mc-power-num">—</b></span>`;
    }
    const ranked = league?.teams_ranked || 0;
    const label = league?.label || m.league_chiclet;
    const oRank = own[read.attackRank] ? `#${own[read.attackRank]}` : "n/r";
    const dRank = opp[read.defenceRank] ? `#${opp[read.defenceRank]}` : "n/r";
    const att = (Number(own[read.attack]) || 0) / pair.par;
    const def = pair.par / Math.max(1, Number(opp[read.defence]) || 0);
    const oppName = side === "home" ? m.away : m.home;
    const edge = expectedEdge(xg, pair[other]);
    const allows = read.id === "chances" ? "the league's chances" : "the league's goals";
    const title =
      `${name}: expected ${xg.toFixed(2)} goals this game from ${read.basis} — ${label} averages ${pair.perGame.toFixed(2)} goals per team-game` +
      ` × ${name}'s ${read.attackWord} ${own[read.attack]} (${att.toFixed(2)}× par, ${oRank}${ranked ? ` of ${ranked}` : ""})` +
      ` × ${oppName}'s ${read.defenceWord} ${opp[read.defence]} (allows ${def.toFixed(2)}× ${allows}, ${dRank}${ranked ? ` of ${ranked}` : ""}).` +
      ` ${edge === "even" ? "The two sides are within" : "Favoured / underdog once the two sides differ by"} ${XG_EDGE} goals.`;
    return (
      `<span class="mc-power-side mc-xg-side ${read.id} ${side} ${edge}" title="${escapeHtml(title)}">` +
      `<b class="mc-power-num">${xg.toFixed(2)}</b>` +
      `<span class="mc-power-rank">${read.attackAbbr} ${own[read.attack]} ${oRank}</span>` +
      `<span class="mc-power-stat">v ${read.defenceAbbr} ${opp[read.defence]} ${dRank}</span>` +
      `<span class="mc-power-tag">${edge}</span>` +
      `</span>`
    );
  }

  function expectedGoalsRowsHtml(m) {
    const league = state.clinical?.leagues?.[m.league_slug];
    const rows = {
      home: clinicalFor(m.league_slug, m.home_id, m.home),
      away: clinicalFor(m.league_slug, m.away_id, m.away),
    };
    const pairs = XG_READS.map((read) => expectedGoalsPair(rows.home, rows.away, league, read));
    const totals = pairs.map((p) => (p.home != null && p.away != null ? (p.home + p.away).toFixed(2) : null));
    const split = pairs.every((p) => p.home != null && p.away != null) && expectedEdge(pairs[0].home, pairs[0].away) !== expectedEdge(pairs[1].home, pairs[1].away);
    const common =
      ` Each side shows the read, then the attack index and league rank it came from, then the defence index and rank it is up against. Favoured / underdog when the two sides differ by ${XG_EDGE} or more.` +
      (split ? " The two reads disagree here: one club's results are a long way from what its chances were worth — expect some regression, but not all of it." : "");
    const helps = {
      chances: `Expected goals from chance quality: the league's goals per team-game × this club's offence power (over 50) × the other club's defence power (50 over it) — the 🎯 and 🛡 rows above, built from xG, shots, shots on target and corners, with goals only a small part${totals[0] ? ` · ${totals[0]} total` : ""}.${common}`,
      results: `Expected goals from results: the league's goals per team-game × this club's scoring power (goals scored per game over the league's, shrunk toward par) × the other club's stopping power (the league's goals per game over what it concedes). No xG or shot data — only the scorelines${totals[1] ? ` · ${totals[1]} total` : ""}.${common}`,
    };
    return pairs.map(
      (pair) =>
        `${expectedGoalsSideHtml(m, "home", rows, pair)}<span class="mc-power-label" title="${escapeHtml(helps[pair.read.id])}"><span class="mc-half-label">⚽ expected</span><span class="mc-half-window">${pair.read.id}</span></span>${expectedGoalsSideHtml(m, "away", rows, pair)}`,
    );
  }

  const POWER_ROWS = [
    { spec: CLINICAL_SPEC, label: "⚡ clinical", help: "Clinical power: goals per 100 xG this season, ranked within the league. 100 = par." },
    {
      spec: OFFENSE_SPEC,
      label: "🎯 offence",
      help: "Offence power: chance creation (xG), shot volume, shots on target, pressure (corners) and goals per game vs the league, ranked within the league (#n/N). 50 = league average; higher creates more. Then goals scored per game with its own league place (#n, most first).",
    },
    {
      spec: DEFENSE_SPEC,
      label: "🛡 defence",
      help: "Defence power: league-average xG allowed per game over this club's, ranked within the league (#n/N). 50 = league average; higher allows fewer / worse chances. Then goals allowed per game with its own league place (#n, fewest first).",
    },
    {
      spec: MOMENTUM_SPEC,
      label: "📈 momentum",
      help: "Momentum: points per game over the last five results, weighted toward the newest, vs the league's points per game. 100 = par form; the letters are the recent results, oldest → newest.",
    },
    {
      spec: POTENTIAL_SPEC,
      label: "🔮 potential",
      help: "Potential: underlying strength from chance quality created and allowed, finishing luck stripped out. 100 = a league-typical side. 'results' is the same index on actual goals — upside when results lag it, overachieving when they run ahead.",
    },
    {
      spec: CLEAN_SHEET_SPEC,
      label: "🧤 clean sheets",
      help: "Clean sheets this season from the archived final scores: total, rank in the league, how many in the last five games, and the share of games kept clean (coloured against the league's share).",
    },
  ];

  const LAST5_HELP =
    "Each of this club's last five archived games: the date, who they faced, the first-half and second-half score as it stood on the pitch (home–away), then clinical / offence / defence (power and league rank) and the archive table rank plus W–D–L as they stood after that night. Away games keep the home club first, so @ Dortmund 2–0 is a 2–0 loss, not 0–2. Oldest → newest. Tap a game to pin its scoreline on top — same idea as the xG line graph — and, when the archive has it, that game's xG chart.";

  function last5OppName(name) {
    return shortTeamName(name, 10) || "—";
  }

  function last5DateLabel(src) {
    const raw = typeof src === "string" ? src : src?.start || src?.date || "";
    if (!raw) return "";
    const iso = /T/.test(raw) ? raw : `${raw}T12:00:00`;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return String(raw);
    return d.toLocaleDateString([], { month: "short", day: "numeric" });
  }

  function last5HalfScore(gf, ga) {
    if (gf == null || ga == null) return "—";
    return `${gf}–${ga}`;
  }

  function last5PitchScore(g, gf, ga) {
    if (gf == null || ga == null) return "—";
    // Stored as this club's scored–allowed; show the scoreboard (home–away).
    return g.venue === "away" ? last5HalfScore(ga, gf) : last5HalfScore(gf, ga);
  }

  function last5GameHalves(g) {
    const known = g.ht_gf != null && g.ht_ga != null;
    const h1 = known ? last5PitchScore(g, g.ht_gf, g.ht_ga) : "—";
    const h2 = known
      ? last5PitchScore(
          g,
          g.h2_gf != null ? g.h2_gf : Math.max(0, Number(g.gf) - Number(g.ht_gf)),
          g.h2_ga != null ? g.h2_ga : Math.max(0, Number(g.ga) - Number(g.ht_ga)),
        )
      : "—";
    return { h1, h2, known };
  }

  function last5FormWords(row) {
    const recent = row?.recent || [];
    if (!recent.length) return "no results yet";
    return recent
      .map((g) => {
        const { h1, h2, known } = last5GameHalves(g);
        const halves = known ? `, 1H ${h1}, 2H ${h2}` : "";
        const when = last5DateLabel(g);
        return `${when ? `${when} ` : ""}${g.letter} ${last5PitchScore(g, g.gf, g.ga)} FT${halves} ${g.venue === "home" ? "v" : "@"} ${g.opponent}`;
      })
      .join(", ");
  }

  function last5GamesTitle(row, name) {
    if (!row) return `${name}: no finished games archived yet for last five`;
    const n = (row.recent || []).length;
    if (!n) return `${row.team}: no finished games archived yet for last five`;
    return `${row.team}: last ${n} game${n === 1 ? "" : "s"} (oldest → newest): ${last5FormWords(row)}.`;
  }

  function last5ThenBits(g) {
    const rec =
      g.then_played != null
        ? `${g.then_wins ?? 0}–${g.then_draws ?? 0}–${g.then_losses ?? 0}`
        : "";
    const rank = (n) => (n != null ? `#${n}` : "n/r");
    const power = (n) => (n != null ? String(n) : "—");
    return {
      rec,
      clin: g.then_clinical != null || g.then_clinical_rank != null ? `${power(g.then_clinical)} ${rank(g.then_clinical_rank)}` : "",
      off: g.then_offense != null || g.then_offense_rank != null ? `${power(g.then_offense)} ${rank(g.then_offense_rank)}` : "",
      def: g.then_defense != null || g.then_defense_rank != null ? `${power(g.then_defense)} ${rank(g.then_defense_rank)}` : "",
      table:
        g.then_table_rank != null
          ? `#${g.then_table_rank}${g.then_table_n ? `/${g.then_table_n}` : ""}${rec ? ` ${rec}` : ""}`
          : rec,
    };
  }

  function last5GameTitle(g) {
    const vs = `${g.venue === "home" ? "v" : "@"} ${g.opponent}`;
    const { h1, h2, known } = last5GameHalves(g);
    const halves = known ? ` · 1H ${h1} · 2H ${h2}` : " · no half-time score archived";
    const day = last5DateLabel(g);
    const when = day ? ` · ${day}` : "";
    const then = last5ThenBits(g);
    const snap = [
      then.clin ? `clinical ${then.clin}` : "",
      then.off ? `offence ${then.off}` : "",
      then.def ? `defence ${then.def}` : "",
      then.table ? `table ${then.table}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    return `${g.letter} ${last5PitchScore(g, g.gf, g.ga)} FT${halves} ${vs}${when}${snap ? ` · as of that night: ${snap}` : ""}`;
  }

  // Which LAST 5 chip of this chiclet has its mini panel open, if any.
  function last5OpenFor(m) {
    const open = state.last5Open[String(m?.event_id)];
    return open && open.side ? open : null;
  }

  function archiveTimelineKey(league, eventId) {
    return `${league}:${eventId}`;
  }

  function last5SelectedGame(m) {
    const open = last5OpenFor(m);
    if (!open) return null;
    const name = open.side === "away" ? m.away : m.home;
    const id = open.side === "away" ? m.away_id : m.home_id;
    const row = clinicalFor(m.league_slug, id, name);
    const recent = row?.recent || [];
    const idx = Number(open.index);
    let game = Number.isInteger(idx) && idx >= 0 && idx < recent.length ? recent[idx] : null;
    if (!game && open.event_id) {
      game = recent.find((g) => String(g.event_id) === String(open.event_id)) || null;
    }
    return { open, game, focusName: name };
  }

  function last5BoardSides(focusName, g, tl) {
    if (tl && !tl.error) {
      return {
        home: tl.home,
        away: tl.away,
        ft: `${tl.home_score ?? "—"}–${tl.away_score ?? "—"}`,
        ht: tl.ht_home != null && tl.ht_away != null ? `${tl.ht_home}–${tl.ht_away}` : "",
      };
    }
    if (!g) return { home: focusName || "—", away: "—", ft: "—", ht: "" };
    const { h1 } = last5GameHalves(g);
    if (g.venue === "away") {
      return {
        home: g.opponent,
        away: focusName,
        ft: last5PitchScore(g, g.gf, g.ga),
        ht: h1 !== "—" ? h1 : "",
      };
    }
    return {
      home: focusName,
      away: g.opponent,
      ft: last5PitchScore(g, g.gf, g.ga),
      ht: h1 !== "—" ? h1 : "",
    };
  }

  function last5GamesSideHtml(m, side) {
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const title = escapeHtml(last5GamesTitle(row, name));
    if (!row || !(row.recent || []).length) {
      return `<span class="mc-power-side mc-form-side ${side} none" title="${title}"><b class="mc-power-num">—</b></span>`;
    }
    const open = last5OpenFor(m);
    const league = row.league_slug || m.league_slug || "";
    const chips = row.recent
      .map((g, i) => {
        const { h1, h2, known } = last5GameHalves(g);
        const vs = `${g.venue === "home" ? "v" : "@"} ${last5OppName(g.opponent)}`;
        const letter = String(g.letter || "").toLowerCase();
        const cls = letter === "w" || letter === "d" || letter === "l" ? letter : "";
        const then = last5ThenBits(g);
        const snap = [
          then.clin ? `<span class="mc-form-then">cl ${escapeHtml(then.clin)}</span>` : "",
          then.off ? `<span class="mc-form-then">off ${escapeHtml(then.off)}</span>` : "",
          then.def ? `<span class="mc-form-then">def ${escapeHtml(then.def)}</span>` : "",
          then.table ? `<span class="mc-form-then tbl">${escapeHtml(then.table)}</span>` : "",
        ].join("");
        const isOpen = open && open.side === side && Number(open.index) === i;
        const tap = ` role="button" tabindex="0" aria-expanded="${isOpen ? "true" : "false"}" data-last5-league="${escapeHtml(league)}" data-last5-event="${escapeHtml(g.event_id || "")}" data-last5-side="${side}" data-last5-index="${i}"`;
        const hint = ` · ${isOpen ? "tap to close" : g.event_id ? "tap for the line graph" : "tap for the score"}`;
        const when = last5DateLabel(g);
        const whenHtml = when ? `<time class="mc-form-when">${escapeHtml(when)}</time>` : "";
        return `<span class="mc-form-g ${cls}${known ? "" : " none"} tap${isOpen ? " open" : ""}"${tap} title="${escapeHtml(last5GameTitle(g) + hint)}">${whenHtml}<em>${escapeHtml(vs)}</em><b>1H ${h1}</b><i>2H ${h2}</i>${snap}</span>`;
      })
      .join("");
    return `<span class="mc-power-side mc-form-side ${side}" title="${title}"><span class="mc-form-games">${chips}</span></span>`;
  }

  function last5GamesRowHtml(m) {
    const row = `${last5GamesSideHtml(m, "home")}<span class="mc-power-label" title="${escapeHtml(LAST5_HELP)}">🥅 last 5</span>${last5GamesSideHtml(m, "away")}`;
    const mini = last5MiniHtml(m);
    // Panel sits above the chips, same as the xG totals sit on top of the line graph.
    return mini ? `${mini}${row}` : row;
  }

  // —— Mini panel of an archived game, opened from a LAST 5 chip ——
  //
  // Scoreline on top (date, teams, FT / HT / 2H), then the same xG line graph
  // the live chiclet draws — totals printed on the chart — then the 90' event
  // strip and the tagged goals.

  const LAST5_MINI_HELP =
    "One of this club's last five games. The scoreline sits on top — date, teams, full-time, half-time, and (when the archive has it) the xG line graph with totals, the same way the live chiclet's xG chart prints its numbers on top. Under that: the 90' event strip and every goal with how it came about.";

  function last5MiniStatus(text, extra = "") {
    return `<span class="mc-last5-status${extra}">${escapeHtml(text)}</span>`;
  }

  function last5MiniGoalHtml(r, league) {
    const side = r.team === "away" ? "away" : "home";
    if (r.kind === "disallowed") {
      const who = escapeHtml(r.player || "goal");
      return `<span class="mc-last5-goal ${side} disallowed" title="${escapeHtml(r.text || "Goal ruled out after a VAR review")}"><i class="mc-key mc-key-${side}"></i><b>${escapeHtml(r.clock || `${r.minute}'`)}</b><span class="mc-last5-who"><s>${who}</s></span> <span class="mc-bl-tag var">VAR ✕</span></span>`;
    }
    const who = r.player ? escapeHtml(r.player) : r.kind === "own_goal" ? "own goal" : "goal";
    const og = r.kind === "own_goal" ? ` <span class="mc-bl-tag og">OG</span>` : "";
    const xg = r.xg != null ? ` <span class="mc-last5-xg">xG ${Number(r.xg).toFixed(2)}</span>` : "";
    const text = r.text ? ` title="${escapeHtml(r.text)}"` : "";
    return `<span class="mc-last5-goal ${side}"${text}><i class="mc-key mc-key-${side}"></i><b>${escapeHtml(r.clock || `${r.minute}'`)}</b><span class="mc-last5-who">${who}</span>${og}${goalTagHtml(r, league)}${xg}</span>`;
  }

  function last5MiniHeadHtml(m, tl) {
    const sel = last5SelectedGame(m);
    if (!sel) return "";
    const { game, focusName } = sel;
    const ready = tl && tl !== "loading" && !tl.error ? tl : null;
    const board = last5BoardSides(focusName, game, ready);
    const focusKey = teamKey(focusName);
    const homeOn = teamKey(board.home) === focusKey;
    const awayOn = !homeOn && teamKey(board.away) === focusKey;
    const name = (n, on) => `<span class="mc-last5-team${on ? " on" : ""}">${escapeHtml(shortTeamName(n, 12) || n || "—")}</span>`;
    const when = last5DateLabel((ready && (ready.start || ready.date)) || game);
    const whenHtml = when ? `<span class="mc-last5-when">${escapeHtml(when)}</span>` : "";
    const letter = game?.letter
      ? `<span class="mc-last5-letter ${escapeHtml(String(game.letter).toLowerCase())}">${escapeHtml(game.letter)}</span>`
      : "";
    const { h1, h2, known } = game ? last5GameHalves(game) : { h1: "", h2: "", known: false };
    const ht = board.ht ? `<span class="mc-last5-ht">HT ${escapeHtml(board.ht)}</span>` : known && h1 !== "—" ? `<span class="mc-last5-ht">HT ${escapeHtml(h1)}</span>` : "";
    const second = known && h2 !== "—" ? `<span class="mc-last5-ht">2H ${escapeHtml(h2)}</span>` : "";
    const xg =
      ready && ready.has_xg && ready.xg
        ? `<span class="mc-last5-xgsum" title="Expected goals built over the 90'">xG ${Number(ready.xg.home_total || 0).toFixed(1)}–${Number(ready.xg.away_total || 0).toFixed(1)}</span>`
        : "";
    const then = game ? last5ThenBits(game) : {};
    const snap = [
      then.clin ? `cl ${then.clin}` : "",
      then.off ? `off ${then.off}` : "",
      then.def ? `def ${then.def}` : "",
      then.table ? `tbl ${then.table}` : "",
    ].filter(Boolean);
    const snapHtml = snap.length
      ? `<span class="mc-last5-then" title="As they stood after that night">${escapeHtml(snap.join(" · "))}</span>`
      : "";
    return `<span class="mc-last5-head">${whenHtml}${letter}<i class="mc-key mc-key-home"></i>${name(board.home, homeOn)}<b class="mc-last5-ft">${escapeHtml(board.ft)}</b>${name(board.away, awayOn)}<i class="mc-key mc-key-away"></i>${ht}${second}${xg}${snapHtml}</span>`;
  }

  function last5MiniHtml(m) {
    const open = last5OpenFor(m);
    if (!open) return "";
    const key = open.event_id ? archiveTimelineKey(open.league, open.event_id) : "";
    const tl = key ? state.archiveTimelines[key] : null;
    const close = `<span class="mc-last5-close" role="button" tabindex="0" title="Close this game" aria-label="Close">×</span>`;
    const head = last5MiniHeadHtml(m, tl);
    let body = "";
    if (open.event_id && (!tl || tl === "loading")) {
      body = last5MiniStatus("loading the archived game…", " loading");
    } else if (tl && tl.error) {
      body = last5MiniStatus(tl.error === "not archived" ? "this game's play-by-play is not in the archive" : "could not load this game", " err");
    } else if (tl && tl !== "loading") {
      const goals = (tl.bulletin || []).filter((r) => r.kind === "goal" || r.kind === "own_goal" || r.kind === "disallowed");
      const list = goals.length
        ? `<span class="mc-last5-goals">${goals.map((r) => last5MiniGoalHtml(r, open.league)).join("")}</span>`
        : `<span class="mc-last5-goals none">no goals</span>`;
      const graph = tl.has_xg ? `<span class="mc-last5-xggraph">${xgSvg(tl)}</span>` : "";
      body = `${graph}<span class="mc-last5-strip">${timelineSvg(tl)}</span>${list}`;
    }
    const miniId = open.event_id || `${open.side}-${open.index}`;
    return `<span class="mc-last5-mini" data-last5-mini="${escapeHtml(miniId)}" title="${escapeHtml(LAST5_MINI_HELP)}">${close}${head}${body}</span>`;
  }

  async function loadArchiveTimeline(league, eventId) {
    const key = archiveTimelineKey(league, eventId);
    if (state.archiveTimelines[key]) return;
    state.archiveTimelines[key] = "loading";
    try {
      const res = await fetch(`/api/archive/timeline?league=${encodeURIComponent(league)}&event_id=${encodeURIComponent(eventId)}`);
      const data = await res.json();
      state.archiveTimelines[key] = res.ok && data && !data.error ? data : { error: (data && data.error) || `http ${res.status}` };
    } catch (err) {
      state.archiveTimelines[key] = { error: String(err) };
    }
    document.querySelectorAll(".match-chiclet").forEach((card) => paintPowerRow(card));
  }

  function toggleLast5Mini(card, chip) {
    const m = card?.__match;
    if (!m || !chip) return;
    const league = chip.dataset.last5League || m.league_slug || "";
    const eventId = String(chip.dataset.last5Event || "");
    const side = chip.dataset.last5Side === "away" ? "away" : "home";
    const index = Number(chip.dataset.last5Index);
    const id = String(m.event_id);
    const open = state.last5Open[id];
    if (open && open.side === side && Number(open.index) === index) delete state.last5Open[id];
    else {
      state.last5Open[id] = { league, event_id: eventId, side, index: Number.isInteger(index) ? index : 0 };
      if (eventId) loadArchiveTimeline(league, eventId);
    }
    paintPowerRow(card);
  }

  function closeLast5Mini(card) {
    const m = card?.__match;
    if (!m) return;
    delete state.last5Open[String(m.event_id)];
    paintPowerRow(card);
  }

  // The chips live inside the chiclet <button>, whose own click opens the
  // pitch and whose mouse-down starts a drag — so these run in the capture
  // phase and stop there. One listener covers every chiclet, including ones
  // re-rendered later.
  function bindLast5MiniTaps() {
    const hit = (e) => {
      const chip = e.target.closest?.(".mc-form-g.tap[data-last5-side]");
      const close = chip ? null : e.target.closest?.(".mc-last5-close");
      // A tap on the open panel itself does nothing, but must not open the pitch.
      const panel = chip || close ? null : e.target.closest?.(".mc-last5-mini");
      if (!chip && !close && !panel) return null;
      const card = (chip || close || panel).closest(".match-chiclet");
      return card ? { chip, close, card } : null;
    };
    document.addEventListener(
      "pointerdown",
      (e) => {
        if (hit(e)) e.stopPropagation();
      },
      true,
    );
    const act = (e) => {
      const h = hit(e);
      if (!h) return;
      e.preventDefault();
      e.stopPropagation();
      if (h.chip) toggleLast5Mini(h.card, h.chip);
      else if (h.close) closeLast5Mini(h.card);
    };
    document.addEventListener("click", act, true);
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key === "Enter" || e.key === " ") act(e);
      },
      true,
    );
  }

  // ---------------------------------------------------------------------------
  // Usual starters out — today's XI and bench checked against who usually starts
  // (the clinical board's `xi.regulars`: started ≥60% of the club's archived
  // games with a squad, once three are in). Matched on ESPN athlete id, since
  // the plays say "H. Son" and the lineups "Son Heung-Min".
  // ---------------------------------------------------------------------------

  const LINEUP_POLL_MS = 2 * 60 * 1000;
  // Nothing to fetch for a game kicking off later than this: ESPN files XIs ~1h before.
  const LINEUP_LOOKAHEAD_MS = 100 * 60 * 1000;
  const LINEUP_RETRY_MS = 5 * 60 * 1000;

  function lineupFor(m) {
    return state.lineups?.[m.event_id] || null;
  }

  // Which regulars are starting, on the bench, or nowhere in the squad today.
  function startersPick(m, side) {
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const xi = row?.xi || null;
    const regulars = xi?.regulars || [];
    const lu = lineupFor(m);
    const today = lu?.available && (lu[side]?.players || []).length ? lu[side] : null;
    const pick = { name, row, xi, regulars, today, starting: [], bench: [], out: [], standIns: [] };
    if (!today || !regulars.length) return pick;
    const starting = new Map(today.players.filter((p) => p.starter).map((p) => [String(p.id || ""), p]));
    const benchIds = new Set([...today.players.filter((p) => !p.starter), ...(today.bench || [])].map((p) => String(p.id || "")));
    const regularIds = new Set(regulars.map((p) => String(p.id)));
    for (const p of regulars) {
      const id = String(p.id);
      if (starting.has(id)) pick.starting.push(p);
      else if (benchIds.has(id)) pick.bench.push(p);
      else pick.out.push(p);
    }
    const starts = new Map((xi.others || []).map((p) => [String(p.id), p]));
    for (const p of today.players) {
      if (!p.starter || regularIds.has(String(p.id || ""))) continue;
      const known = starts.get(String(p.id || ""));
      pick.standIns.push({ id: p.id, short: p.short || p.name, pos: p.pos || known?.pos || "", starts: known?.starts || 0, bench: known?.bench || 0 });
    }
    return pick;
  }

  function startersPlayerWords(p, games) {
    return `${p.short}${p.pos ? ` (${p.pos})` : ""} ${p.starts}/${games}`;
  }

  function startersTitle(m, side, pick) {
    const { name, xi, regulars, today } = pick;
    const games = xi?.games || 0;
    const minGames = state.clinical?.regular_min_games || 3;
    if (!xi || games < minGames) {
      return `${name}: who usually starts needs ${minGames} archived games with a squad — ${games} so far`;
    }
    if (!regulars.length) return `${name}: nobody has started 60% of the ${games} archived games — the XI rotates too much to call anyone a regular`;
    const list = `Usual XI (starts over ${games} archived games): ${regulars.map((p) => startersPlayerWords(p, games)).join(", ")}.`;
    if (!today) {
      const when = m.state === "pre" ? "ESPN files XIs about an hour before kickoff." : "Waiting for ESPN to file today's XI.";
      return `${name}: ${list} ${when}`;
    }
    const bits = [];
    bits.push(`${pick.starting.length} of ${regulars.length} regulars start today.`);
    if (pick.out.length) bits.push(`OUT (not in the squad): ${pick.out.map((p) => startersPlayerWords(p, games)).join(", ")}.`);
    if (pick.bench.length) bits.push(`On the bench: ${pick.bench.map((p) => startersPlayerWords(p, games)).join(", ")}.`);
    if (pick.standIns.length) bits.push(`Standing in: ${pick.standIns.map((p) => startersPlayerWords(p, games)).join(", ")}.`);
    return `${name}: ${bits.join(" ")} ${list}`;
  }

  function startersChip(p, games, cls) {
    return `<span class="mc-xi-p ${cls}" title="${escapeHtml(startersPlayerWords(p, games))}"><em>${cls}</em><b>${escapeHtml(p.short)}</b><i>${escapeHtml(`${p.starts}/${games}${p.pos ? ` ${p.pos}` : ""}`)}</i></span>`;
  }

  function startersSideHtml(m, side) {
    const pick = startersPick(m, side);
    const title = escapeHtml(startersTitle(m, side, pick));
    const games = pick.xi?.games || 0;
    if (!pick.regulars.length || !pick.today) {
      const note = !pick.regulars.length ? "" : m.state === "pre" ? `<span class="mc-power-rank">XI ~1h before KO</span>` : `<span class="mc-power-rank">XI pending</span>`;
      return `<span class="mc-power-side mc-xi-side ${side} none" title="${title}"><b class="mc-power-num">—</b>${note}</span>`;
    }
    const missing = pick.out.length + pick.bench.length;
    const count = `<span class="mc-power-rank mc-xi-n">${pick.starting.length}/${pick.regulars.length} reg</span>`;
    if (!missing) {
      return `<span class="mc-power-side mc-xi-side ${side} full" title="${title}"><b class="mc-power-num">full XI</b>${count}</span>`;
    }
    const chips = [...pick.out.map((p) => startersChip(p, games, "out")), ...pick.bench.map((p) => startersChip(p, games, "bench"))].join("");
    return `<span class="mc-power-side mc-xi-side ${side}${pick.out.length ? " missing" : ""}" title="${title}"><span class="mc-xi-list">${chips}</span>${count}</span>`;
  }

  const STARTERS_HELP =
    "Usual starters missing today. A regular is anyone who started at least 60% of the club's archived games with a squad (three games minimum); the count after each name is his starts over those games. OUT = not in today's squad at all; BENCH = named among the substitutes. The small number is how many regulars start today out of the club's regulars. Full XI = every regular starts. Hover a side for the whole usual XI and who is standing in. XIs land on ESPN about an hour before kickoff.";

  function startersRowHtml(m) {
    if (isFinishedMatch(m) || isDeadMatch(m)) return [];
    return [`${startersSideHtml(m, "home")}<span class="mc-power-label" title="${escapeHtml(STARTERS_HELP)}">👥 starters</span>${startersSideHtml(m, "away")}`];
  }

  // A game is worth a lineup call when it is live, or kicks off within the lookahead.
  function lineupWanted(m) {
    if (!m || isFinishedMatch(m) || isDeadMatch(m)) return false;
    if (m.state !== "pre") return true;
    const d = kickoffDate(m);
    return !!(d && d.getTime() - Date.now() < LINEUP_LOOKAHEAD_MS);
  }

  let lineupSweep = null;

  // One pass over the rendered chiclets, one request at a time so a busy board
  // does not burst 30 summary calls at once. Cheap when everything is fresh.
  function refreshChicletLineups() {
    if (lineupSweep) return lineupSweep;
    state.lineups = state.lineups || {};
    const cards = [...document.querySelectorAll(".match-chiclet")].filter((c) => c.__match && lineupWanted(c.__match));
    lineupSweep = (async () => {
      for (const card of cards) {
        const m = card.__match;
        const prev = state.lineups[m.event_id];
        const age = prev ? Date.now() - prev._ts : Infinity;
        if (prev && age < (prev.available ? LINEUP_POLL_MS : LINEUP_RETRY_MS)) {
          // Fresh already (the same game sits on the Similar tab too) — just make sure it is drawn.
          paintPowerRow(card);
          continue;
        }
        try {
          const data = await (await fetch(`/api/live/lineups?${liveQuery(m)}`)).json();
          data._ts = Date.now();
          state.lineups[m.event_id] = data;
          if (card.isConnected) paintPowerRow(card);
        } catch (err) {
          /* keep the last squad; next sweep retries */
        }
      }
    })().finally(() => {
      lineupSweep = null;
    });
    return lineupSweep;
  }

  // ---------------------------------------------------------------------------
  // Goals-per-half odds — 1st-half total goals before the break, 2nd-half total goals
  // after it given the half-time score, from each club's archived games
  // ---------------------------------------------------------------------------

  const GOAL_BUCKETS = ["0", "1", "2", "3+"];

  // { phase: "1h" | "ht" | "2h", htHome, htAway, unknown } or null when the game is over.
  function halfPhase(m) {
    if (!m || isFinishedMatch(m) || isDeadMatch(m)) return null;
    if (m.state === "pre") return { phase: "1h" };
    const tl = state.timelines?.[m.event_id];
    const text = `${m.detail || ""} ${m.clock || ""}`.toLowerCase();
    let phase = null;
    if (/half\s*-?\s*time|\bht\b/.test(text)) phase = "ht";
    else if (/2nd|second/.test(text)) phase = "2h";
    else if (/1st|first/.test(text)) phase = "1h";
    const events = tl?.events || [];
    if (events.some((e) => Number(e.period) >= 2)) phase = "2h";
    if (!phase) {
      const clockMin = parseInt(String(m.clock || ""), 10);
      const min = Number.isFinite(clockMin) ? clockMin : Number(tl?.minute) || 0;
      phase = min > 45 ? "2h" : "1h";
    }
    if (phase === "1h") return { phase };
    if (phase === "ht") {
      const shown = displayedScore(m, tl);
      return { phase, htHome: shown.home, htAway: shown.away };
    }
    if (!tl) return { phase, unknown: true };
    let htHome = 0;
    let htAway = 0;
    for (const e of events) {
      if (e.kind !== "goal" && e.kind !== "own_goal") continue;
      const firstHalf = e.period != null ? Number(e.period) === 1 : Number(e.minute) <= 45;
      if (!firstHalf) continue;
      if (e.team === "home") htHome += 1;
      else if (e.team === "away") htAway += 1;
    }
    return { phase, htHome, htAway };
  }

  // Half-time score from this club's view: 2–0 if they lead, 0–2 if they trail.
  function ownHtScore(hp, side) {
    if (!hp || hp.unknown || hp.htHome == null || hp.htAway == null) return "";
    return side === "home" ? `${hp.htHome}–${hp.htAway}` : `${hp.htAway}–${hp.htHome}`;
  }

  function halfGoalsPick(m, side, hp, windowName) {
    const league = state.clinical?.leagues?.[m.league_slug];
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const minN = state.clinical?.leagues?.[m.league_slug]?.half_goals_min_sample || 3;
    const recent = windowName === "recent";
    const club = recent ? row?.recent_half_goals : row?.half_goals;
    let own = null;
    let wide = null;
    let key = "";
    if (hp.phase === "1h") {
      own = club?.first || null;
      // Last 5 stays this club's own games. The league table is the season, so it
      // only fills in when the season row has nothing of the club's own.
      wide = recent ? null : league?.half_goals?.first || null;
    } else if (!hp.unknown) {
      key = side === "home" ? `${hp.htHome}-${hp.htAway}` : `${hp.htAway}-${hp.htHome}`;
      own = club?.second_by_ht?.[key] || null;
      wide = recent ? null : league?.half_goals?.second_by_ht?.[`${hp.htHome}-${hp.htAway}`] || null;
    }
    // The league tables are home–away view, so the away side's "scored" is the league's "allowed".
    const orient = (split) => {
      if (!split) return null;
      if (side === "home") return split;
      return { total: split.total, scored: split.allowed, allowed: split.scored };
    };
    const ownN = own?.total?.n || 0;
    const wideSplit = orient(wide);
    const wideN = wideSplit?.total?.n || 0;
    // The club's own matching games always lead — even one 0-0 half is that club's history.
    // Thin samples (below minN) are flagged and the league-wide split rides along for context.
    if (own && ownN) return { split: own, source: "own", thin: ownN < minN, wide: recent || !wideN ? null : wideSplit, row, name, key, ownN, windowName };
    if (!recent && wideN) return { split: wideSplit, source: "league", thin: false, wide: null, row, name, key, ownN, windowName };
    return { split: null, source: "", thin: false, wide: null, row, name, key, ownN, windowName };
  }

  function bucketWords(dist) {
    const n = dist.n;
    return GOAL_BUCKETS.map((b, i) => `${b} goal${b === "1" ? "" : "s"} ${Math.round((100 * dist.counts[i]) / n)}% (${dist.counts[i]})`).join(" · ");
  }

  // metric: "total" (both sides), "scored" (the club's own goals) or "allowed"
  function halfGoalsTitle(m, side, hp, pick, metric) {
    const leagueLabel = state.clinical?.leagues?.[m.league_slug]?.label || m.league_chiclet;
    const noun = metric === "total" ? "total goals (both sides)" : metric === "scored" ? `goals scored by ${pick.name}` : `goals allowed by ${pick.name}`;
    const span = pick.windowName === "recent" ? "last 5 games" : "whole season";
    const htWords = `${pick.key.replace("-", "–")} half-time score from ${pick.name}'s side`;
    const what = hp.phase === "1h" ? `${noun} in the first half` : `${noun} in the second half after a ${htWords}`;
    if (hp.unknown) return `${pick.name}: waiting for the timeline to read the half-time score`;
    const dist = pick.split?.[metric];
    if (!dist) return `${pick.name}: no archived games yet to split ${what} (${span})`;
    const n = dist.n;
    const games = hp.phase === "1h" ? `archived game${n === 1 ? "" : "s"}` : `archived game${n === 1 ? "" : "s"} that stood ${pick.key.replace("-", "–")} at the break`;
    if (pick.source === "own") {
      let text = `${pick.name}: ${what} — ${bucketWords(dist)}. From ${pick.name}'s ${n} ${games}, ${span}.`;
      if (pick.thin && pick.wide?.[metric]?.n) {
        const w = pick.wide[metric];
        text += ` Thin sample — league-wide over ${w.n} ${leagueLabel} game${w.n === 1 ? "" : "s"}: ${bucketWords(w)}.`;
      }
      return text;
    }
    return `${pick.name}: ${what} — ${bucketWords(dist)}. From ${n} ${leagueLabel} game${n === 1 ? "" : "s"} league-wide (${pick.name} has no matching game archived yet).`;
  }

  function halfGoalsSideHtml(m, side, hp, metric, windowName) {
    const pick = halfGoalsPick(m, side, hp, windowName);
    const title = escapeHtml(halfGoalsTitle(m, side, hp, pick, metric));
    const dist = pick.split?.[metric];
    if (hp.unknown || !dist) {
      return `<span class="mc-power-side mc-half-side ${side} none" title="${title}"><b class="mc-power-num">—</b></span>`;
    }
    const n = dist.n;
    const pcts = dist.counts.map((c) => Math.round((100 * c) / n));
    const top = Math.max(...pcts);
    const cells = GOAL_BUCKETS.map(
      (b, i) =>
        `<span class="mc-half-b${pcts[i] === top ? " top" : ""}"><b>${b}</b><span class="mc-half-pct">${pcts[i]}%</span><span class="mc-half-c">(${dist.counts[i]})</span></span>`,
    ).join("");
    const src = pick.source === "league" ? `<span class="mc-power-rank mc-half-n">${n} lg</span>` : `<span class="mc-power-rank mc-half-n">${n} g</span>`;
    const htTag = hp.phase !== "1h" && pick.key ? `<span class="mc-half-ht">${escapeHtml(pick.key.replace("-", "–"))}</span>` : "";
    const cls = `${side} ${metric} ${pick.source}${pick.thin ? " thin" : ""}`;
    return `<span class="mc-power-side mc-half-side ${cls}" title="${title}">${htTag}${cells}${src}</span>`;
  }

  const HALF_METRICS = [
    { metric: "total", word: "goals", noun: "total goals (both sides)" },
    { metric: "scored", word: "scored", noun: "goals the club itself scored" },
    { metric: "allowed", word: "allowed", noun: "goals the club allowed" },
  ];

  const HALF_WINDOWS = [
    { id: "season", tag: "season" },
    { id: "recent", tag: "last 5" },
  ];

  function halfGoalsRowsHtml(m) {
    const hp = halfPhase(m);
    if (!hp) return [];
    const common =
      " Each bucket shows the percent and, beside it, how many games landed there. Bold = most common. The small number after the buckets is how many of the club's own games the split comes from; dashed cells mean a thin sample (the season tooltip adds the league-wide split), 'lg' means the club has no matching game yet so the league-wide season split is shown. Last 5 is only that club's last five games.";
    const homeHt = ownHtScore(hp, "home");
    const awayHt = ownHtScore(hp, "away");
    return HALF_METRICS.flatMap(({ metric, word, noun }) =>
      HALF_WINDOWS.map(({ id, tag }) => {
        const label = hp.phase === "1h" ? `🥅 1H ${word}` : "🥅 2H " + word;
        const span = id === "recent" ? "the last 5 games" : "the whole season";
        const help =
          hp.phase === "1h"
            ? `How often each club's first halves produced 0 / 1 / 2 / 3+ ${noun}, over ${span}.${common}`
            : hp.unknown
              ? `Waiting for the timeline to read the half-time score.${common}`
              : `Each side uses its own score at the break: home after ${homeHt}, away after ${awayHt}. So a 2–0 home lead looks up the home club's games when they led 2–0, and the away club's games when they trailed 0–2 — never the leader's sample on the trailer. How often those second halves produced 0 / 1 / 2 / 3+ ${noun}, over ${span}.${common}`;
        return `${halfGoalsSideHtml(m, "home", hp, metric, id)}<span class="mc-power-label" title="${escapeHtml(help)}"><span class="mc-half-label">${label}</span><span class="mc-half-window">${tag}</span></span>${halfGoalsSideHtml(m, "away", hp, metric, id)}`;
      }),
    );
  }

  // ---------------------------------------------------------------------------
  // No more goals this half — server-side model (/api/nogoal/live), one row per live game
  // ---------------------------------------------------------------------------

  function nogoalRowHtml(m) {
    if (m?.state !== "in") return "";
    const ev = state.nogoal?.live?.[String(m.event_id)];
    if (!ev) return "";
    const half = ev.period === 1 ? "1H" : "2H";
    const end = ev.period === 1 ? "HT" : "FT";
    const sig = ev.signal;
    const status = sig?.status || "";
    const tone = status === "held" ? "held" : status === "busted" ? "busted" : status === "open" ? "fired" : ev.ready ? "fired" : ev.p_no_goal >= ev.threshold ? "late" : ev.window === "before" ? "early" : "quiet";
    const badge =
      status === "open"
        ? `signal ${sig.fired_minute}′`
        : status === "held"
          ? `✅ held (${sig.fired_minute}′)`
          : status === "busted"
            ? `❌ busted ${sig.resolved_minute ?? ""}′`
            : ev.league_enabled === false
              ? "league off"
              : ev.phase === "ht"
              ? "HT · window opens 2H"
              : ev.window === "before"
                ? `window ${ev.window_minutes[0]}′–${ev.window_minutes[1]}′`
                : ev.window === "after"
                  ? "past window"
                  : ev.ready
                    ? "TRIGGER"
                    : `needs ${Math.round(ev.threshold * 100)}%`;
    const boxBits = [];
    if (ev.box_total != null) {
      boxBits.push(`box ${ev.box_total}${ev.inplay_bucket && ev.inplay_bucket !== "normal" ? ` ${ev.inplay_bucket}` : ""}`);
    }
    if (ev.habit_bucket && ev.habit_bucket !== "normal") boxBits.push(`${ev.habit_bucket} fixture`);
    const boxTitle =
      (ev.box_total != null
        ? ` × box entries so far ${ev.box_total} (${escapeHtml(m.home || "home")} ${ev.box_home} · ${escapeHtml(m.away || "away")} ${ev.box_away}; ${ev.inplay_bucket || "—"} for the minute) ${(ev.inplay_factor ?? 1).toFixed(2)}`
        : "") +
      (ev.habit_bucket
        ? ` × these clubs usually reach the box ${ev.habit_expected}× a half (${ev.habit_bucket} fixture) ${(ev.habit_factor ?? 1).toFixed(2)}`
        : "");
    const title =
      `P(no goal to ${end}) ${ev.p_no_goal_pct}% — ${ev.lambda.toFixed(2)} goals still expected: ` +
      `${ev.minutes_left}′ + stoppage left (base ${ev.base_lambda.toFixed(2)}) × league ${ev.league_factor.toFixed(2)} × ` +
      `${ev.zero_zero ? "still 0–0" : "game has goals"} ${ev.state_factor.toFixed(2)}${boxTitle}. ` +
      `Break-even decimal odds ${ev.break_even_odds}. Trigger fires once per half at ≥ ${Math.round(ev.threshold * 100)}% inside ${ev.window_minutes[0]}′–${ev.window_minutes[1]}′. ` +
      `Passes into the penalty box are the edge found working backwards from every 0–0 half; shots and xG so far add nothing once they are in.`;
    const sub = `no goal · odds ≥ ${ev.break_even_odds}${boxBits.length ? ` · ${boxBits.join(" · ")}` : ""}`;
    return `<span class="mc-nogoal ${tone}" title="${escapeHtml(title)}"><span class="mc-nogoal-label">🚫 rest of ${half}</span><b class="mc-nogoal-pct">${ev.p_no_goal_pct}%</b><span class="mc-nogoal-sub">${escapeHtml(sub)}</span><span class="mc-nogoal-badge">${escapeHtml(badge)}</span></span>`;
  }

  async function refreshNogoal() {
    try {
      const payload = await (await fetch("/api/nogoal/live")).json();
      state.nogoal = payload;
      paintClinicalRows();
      const betsOn = document.querySelector(".tab[data-tab='bets']")?.classList.contains("active");
      if (betsOn) refreshBets({ quiet: true });
      const zeroOn = document.querySelector(".tab[data-tab='zero']")?.classList.contains("active");
      if (zeroOn) refreshZero({ quiet: true });
    } catch (err) {
      /* keep the last reading */
    }
  }

  function clinicalRowHtml(m) {
    if (!state.clinical && !state.standings) return "";
    const rows = [];
    if (state.clinical) {
      for (const row of POWER_ROWS) {
        rows.push(
          `${powerSideHtml(m, "home", row.spec)}<span class="mc-power-label" title="${escapeHtml(row.help)}">${row.label}</span>${powerSideHtml(m, "away", row.spec)}`,
        );
      }
      const afterMomentum = rows.findIndex((html) => html.includes("📈 momentum"));
      const last5 = last5GamesRowHtml(m);
      if (afterMomentum >= 0) rows.splice(afterMomentum + 1, 0, last5);
      else rows.push(last5);
      // Expected goals read straight off the offence and defence rows, so they sit under them.
      const afterDefence = rows.findIndex((html) => html.includes("🛡 defence"));
      const expected = expectedGoalsRowsHtml(m);
      if (afterDefence >= 0) rows.splice(afterDefence + 1, 0, ...expected);
      else rows.push(...expected);
      // How the goals came about sits under the clean sheets it explains.
      const afterClean = rows.findIndex((html) => html.includes("🧤 clean sheets"));
      const goalMix = goalMixRowHtml(m);
      if (afterClean >= 0) rows.splice(afterClean + 1, 0, goalMix);
      else rows.push(goalMix);
      // Who is missing comes first: it frames every power number below it.
      rows.unshift(...startersRowHtml(m));
    }
    if (state.standings) rows.unshift(standingsRowHtml(m));
    const nogoal = nogoalRowHtml(m);
    if (nogoal) rows.unshift(nogoal);
    return rows.concat(state.clinical ? halfGoalsRowsHtml(m) : []).join("\n      ");
  }

  function paintPowerRow(card) {
    const el = card?.querySelector?.(".mc-power[data-power-for]");
    const m = card?.__match;
    if (!el || !m) return;
    const html = clinicalRowHtml(m);
    // Compare against what we last wrote — the browser re-serialises innerHTML differently.
    if (el.__powerHtml === html) return;
    el.__powerHtml = html;
    el.innerHTML = html;
  }

  function paintClinicalRows() {
    document.querySelectorAll(".mc-power[data-power-for]").forEach((el) => paintPowerRow(el.closest(".match-chiclet")));
    document.querySelectorAll(".mc-teams").forEach((el) => paintTeamStandings(el.closest(".match-chiclet")));
    paintBoxRates();
    paintGoalRarity();
    paintAllowedTables();
  }

  function boxRateText(value) {
    if (value == null || value === "") return "—";
    const n = Number(value);
    return Number.isFinite(n) ? n.toFixed(1) : "—";
  }

  function boxTouchesNow(tl, side) {
    // Same events as the dots: a touch in the other team's box, once, until the
    // ball has been on the other half. Passes into the box (the season rate)
    // are a different count.
    const block = tl?.end_to_end;
    if (!block || (block.home == null && block.away == null)) return null;
    const { now } = chartAxis(tl);
    const halfOf = (p) => {
      if (p.half === "2h" || p.half === "2") return "2";
      if (p.half === "1h" || p.half === "1") return "1";
      return Number(p.minute) > 45 ? "2" : "1";
    };
    let h1 = 0;
    let h2 = 0;
    for (const p of endToEndEvents(block)) {
      if (p.team !== side || p.minute > now + 0.02) continue;
      if (halfOf(p) === "2") h2 += 1;
      else h1 += 1;
    }
    return { total: h1 + h2, h1, h2 };
  }

  // The four cells of the box table: season / last 5 × to score / to allow.
  const BOX_CELLS = [
    { key: "box_per_goal", kind: "for", window: "season", touches: "box_touches", goals: "box_goals", games: "box_games" },
    { key: "recent_box_per_goal", kind: "for", window: "last 5", touches: "recent_box_touches", goals: "recent_box_goals", games: "recent_box_games" },
    { key: "box_per_goal_against", kind: "against", window: "season", touches: "box_touches_against", goals: "box_goals_against", games: "box_games_against" },
    { key: "recent_box_per_goal_against", kind: "against", window: "last 5", touches: "recent_box_touches_against", goals: "recent_box_goals_against", games: "recent_box_games_against" },
  ];

  // To score: fewer touches per goal than the league is good. To allow: more is good.
  function boxRateTone(value, par, kind) {
    if (value == null || !par) return "";
    const edge = (Number(value) - Number(par)) / Number(par);
    if (!Number.isFinite(edge) || Math.abs(edge) < 0.1) return "";
    const good = kind === "for" ? edge < 0 : edge > 0;
    return good ? " up" : " down";
  }

  function boxRateGameText(now) {
    return now
      ? `This game: ${now.total} touches in the other box so far (${now.h1} in the 1st half, ${now.h2} in the 2nd) — the dots on the graph.`
      : "This game: the box graph is not in yet.";
  }

  function boxRateCellHtml(row, spec, league) {
    const par = league?.par_box_per_goal;
    const what = spec.kind === "for" ? "to score" : "to allow";
    if (!row) {
      return `<span class="mc-box-cell none" title="${escapeHtml(`${spec.window} ${what}: no finished games archived yet`)}"><b>–</b><small>no games</small></span>`;
    }
    const games = Number(row[spec.games]) || 0;
    const touches = Number(row[spec.touches]) || 0;
    const goals = Number(row[spec.goals]) || 0;
    if (!games) {
      return `<span class="mc-box-cell none" title="${escapeHtml(`${spec.window} ${what}: no box touches archived`)}"><b>–</b><small>no games</small></span>`;
    }
    const value = row[spec.key];
    const rank = row[`${spec.key}_rank`];
    const rankN = league?.box_rank_n?.[spec.key] || league?.teams_ranked || 0;
    const leagueName = league?.label || row.league_chiclet || "the league";
    const goalWord = goals === 1 ? "goal" : "goals";
    const who = spec.kind === "for" ? "passes into the other box" : "opponent passes into this box";
    const ratio =
      value == null
        ? `${touches} ${who} and 0 ${spec.kind === "for" ? "goals scored" : "goals allowed"}`
        : `${boxRateText(value)} — ${touches} ${who} ÷ ${goals} ${goalWord} ${spec.kind === "for" ? "scored" : "allowed"}`;
    const rankText = rank ? `#${rank} of ${rankN} in ${leagueName}` : "unranked";
    const parText = par != null ? `league ${boxRateText(par)}` : "";
    const tip = `${spec.window} ${what}: ${ratio} over ${games} game${games === 1 ? "" : "s"} · ${rankText}${parText ? ` · ${parText}` : ""}`;
    const main = value == null ? "∞" : boxRateText(value);
    const rankHtml = rank ? `<i class="mc-box-rank">#${rank}</i>` : `<i class="mc-box-rank mc-box-rank-none">–</i>`;
    return `<span class="mc-box-cell${boxRateTone(value, par, spec.kind)}" title="${escapeHtml(tip)}"><b>${main}</b><small>${touches}–${goals}</small>${rankHtml}</span>`;
  }

  function boxRateSideHtml(m, side, tl) {
    const name = side === "home" ? m.home : m.away;
    const row = clinicalFor(m.league_slug, side === "home" ? m.home_id : m.away_id, name);
    const league = row?._league || state.clinical?.leagues?.[m.league_slug] || null;
    const now = boxTouchesNow(tl, side);
    const game = now
      ? `<b>${now.total}</b><span class="mc-box-win">now</span><b>${now.h1}</b><span class="mc-box-win">1H</span><b>${now.h2}</b><span class="mc-box-win">2H</span>`
      : `<b>—</b><span class="mc-box-win">now</span><b>—</b><span class="mc-box-win">1H</span><b>—</b><span class="mc-box-win">2H</span>`;
    const nameCell = `<span class="mc-box-rate-side ${side}" title="${escapeHtml(`${row?.team || name}: ${boxRateGameText(now)}`)}"><span class="mc-box-rate-name">${escapeHtml(shortName(name))}</span><span class="mc-box-game">${game}</span></span>`;
    return nameCell + BOX_CELLS.map((spec) => boxRateCellHtml(row, spec, league)).join("");
  }

  function boxRateRowInner(m, tl) {
    const timeline = tl || state.timelines?.[m?.event_id];
    const league = state.clinical?.leagues?.[m?.league_slug];
    const help =
      "Touches in the box per goal — completed passes into a penalty area, divided by goals. To score is this club’s passes into the other box per goal it scored (fewer is better). To allow is the opponents’ passes into this club’s box per goal it conceded (more is better). Season uses every archived game with box data; last 5 is the club’s last five results. #n is the rank in the league for that column. Green is 10%+ better than the league, amber 10%+ worse. A window with no goals shows ∞. Under each name, now / 1H / 2H count this game’s dots on the graph.";
    const par = league?.par_box_per_goal;
    const key = `${par != null ? `League ${boxRateText(par)} · ` : ""}<small>touches–goals · #rank</small>`;
    return `<span class="mc-box-head"><span class="mc-box-rate-label" title="${escapeHtml(help)}">touches in the box per goal</span><span class="mc-box-key">${key}</span></span>
      <span class="mc-box-grid">
        <span></span>
        <span class="mc-box-group" title="Passes into the other box this club needs to score once — fewer is better">To score</span>
        <span class="mc-box-group" title="Passes into this club’s box opponents need to score once — more is better">To allow</span>
        <span></span>
        <span class="mc-box-h">Season</span><span class="mc-box-h">Last 5</span>
        <span class="mc-box-h">Season</span><span class="mc-box-h">Last 5</span>
        ${boxRateSideHtml(m, "home", timeline)}
        ${boxRateSideHtml(m, "away", timeline)}
      </span>`;
  }

  function boxRateRowHtml(m, tl) {
    if (!m) return "";
    return `<span class="mc-box-rate" data-box-rate-for="${escapeHtml(m.event_id || "")}">${boxRateRowInner(m, tl)}</span>`;
  }

  // The rarity beside each goal's category comes from the clinical board, so the
  // bulletin is redrawn when that lands — a cached timeline may have painted first.
  function paintGoalRarity() {
    document.querySelectorAll(".mc-bulletin[data-bulletin-for]").forEach((el) => {
      const card = el.closest(".match-chiclet");
      const m = card?.__match;
      const tl = m && state.timelines?.[m.event_id];
      if (!tl) return;
      const html = chicletBulletinHtml(tl, m);
      if (el.__html === html) return;
      el.__html = html;
      el.innerHTML = html;
    });
  }

  function paintBoxRates() {
    document.querySelectorAll(".mc-box-rate[data-box-rate-for]").forEach((el) => {
      const card = el.closest(".match-chiclet");
      const m = card?.__match;
      if (!m) return;
      const html = boxRateRowInner(m, state.timelines?.[m.event_id]);
      if (el.__html === html) return;
      el.__html = html;
      el.innerHTML = html;
    });
  }

  async function refreshClinical() {
    try {
      const board = await (await fetch("/api/clinical")).json();
      state.clinical = board;
      paintClinicalRows();
    } catch (err) {
      /* chiclets simply show — until the next poll */
    }
  }

  async function refreshStandings() {
    try {
      const board = await (await fetch("/api/live/standings")).json();
      state.standings = board;
      paintClinicalRows();
    } catch (err) {
      /* table row stays empty until the next poll */
    }
  }

  // xG divided by a count, so a 30-yard screamer (xG ≈ 0.03) barely moves it the
  // way a goal moves goals-per-shot. "—" until there is something to divide by.
  function xgPer(xg, n) {
    return n > 0 ? (Number(xg || 0) / n).toFixed(2) : "—";
  }

  // One column per stat, one row per period, so every number sits under its label
  // and above its half-split instead of wrapping wherever the pills happened to break.
  const STAT_COLS = [
    { key: "shots", label: "Shots", help: "Shots, including blocked" },
    { key: "sot", label: "SOT", help: "Shots on target" },
    { key: "blocked", label: "Blocked", help: "Shots blocked" },
    { key: "corners", label: "Corners", help: "Corners" },
    { key: "fouls", label: "Fouls", help: "Fouls committed" },
    { key: "xg", label: "xG", help: "Expected goals" },
    { key: "box", label: "Box", help: "Passes and crosses received inside the other box" },
    { key: "xg_shot", label: "xG/shot", help: "Expected goals per shot — chance quality; a worldie barely moves it" },
    { key: "xg_box", label: "xG/box", help: "Expected goals per pass into the box — what getting into this defence turns into" },
  ];

  function chicletStatCells(c, xgHome, xgAway, box) {
    const counts = c || {};
    const homeShots = (counts.home_shot || 0) + (counts.home_shot_on || 0) + (counts.home_blocked || 0) + (counts.home_goal || 0);
    const awayShots = (counts.away_shot || 0) + (counts.away_shot_on || 0) + (counts.away_blocked || 0) + (counts.away_goal || 0);
    const cells = {
      shots: [homeShots, awayShots],
      sot: [(counts.home_shot_on || 0) + (counts.home_goal || 0), (counts.away_shot_on || 0) + (counts.away_goal || 0)],
      blocked: [counts.home_blocked || 0, counts.away_blocked || 0],
      corners: [counts.home_corner || 0, counts.away_corner || 0],
      fouls: [counts.home_foul || 0, counts.away_foul || 0],
      xg: [Number(xgHome || 0).toFixed(2), Number(xgAway || 0).toFixed(2)],
    };
    if (box) {
      cells.box = [box.home, box.away];
      cells.xg_shot = [xgPer(xgHome, homeShots), xgPer(xgAway, awayShots)];
      cells.xg_box = [xgPer(xgHome, box.home), xgPer(xgAway, box.away)];
    }
    const quiet = homeShots + awayShots + cells.corners[0] + cells.corners[1] + cells.fouls[0] + cells.fouls[1] === 0 && !(box && box.home + box.away);
    return { cells, quiet };
  }

  function boxEntryCounts(tl, half) {
    // half: "1" | "2" | "" for the whole game. null when the feed kept no box entries.
    const box = tl?.box_entries;
    if (!box || typeof box !== "object") return null;
    const halves = half ? [half] : ["1", "2"];
    const count = (side) => halves.reduce((n, h) => n + ((box[h] || {})[side] || []).length, 0);
    return { home: count("home"), away: count("away") };
  }

  const TONE_CLASS = (t) => (t > 0 ? " tight" : t < 0 ? " loose" : "");

  function gridCellHtml(col, v, cls) {
    if (!v) return `<span class="mc-grid-cell ${cls}"></span>`;
    const [h, a, th = 0, ta = 0, detail = ""] = v;
    const title = `${col.label} — home vs away${detail ? ` · ${detail}` : ""}`;
    return `<span class="mc-grid-cell ${cls}" title="${escapeHtml(title)}"><b class="mc-h${TONE_CLASS(th)}">${h}</b><span class="mc-stat-sep">–</span><b class="mc-a${TONE_CLASS(ta)}">${a}</b></span>`;
  }

  // cols: [{key,label,help}]; rows: [{period, help, quiet, cells: {key: [h, a, toneH, toneA, detail]}}]
  // Rendered twice: stats across / periods down for wide screens, and transposed
  // (stats down, Game · 1H · 2H across) for phones, where nine columns would not fit.
  // CSS shows one or the other.
  function statGridHtml(cols, rows, opts = {}) {
    const cornerAttr = opts.help ? ` title="${escapeHtml(opts.help)}"` : "";
    const corner = `<span class="mc-grid-corner"${cornerAttr}>${opts.corner || ""}</span>`;
    const head = cols.map((c) => `<span class="mc-grid-head" title="${escapeHtml(c.help || c.label)}">${c.label}</span>`).join("");
    const body = rows
      .map((r) => {
        const cls = `mc-grid-row${r.quiet ? " mc-grid-quiet" : ""}`;
        const period = `<span class="mc-grid-period ${cls}"${r.help ? ` title="${escapeHtml(r.help)}"` : ""}>${r.period}</span>`;
        return period + cols.map((c) => gridCellHtml(c, r.cells[c.key], cls)).join("");
      })
      .join("");
    const cls = `mc-stat-grid${opts.cls ? ` ${opts.cls}` : ""}`;
    const wide = `<span class="${cls} mc-grid-wide" style="--cols:${cols.length}">${corner}${head}${body}</span>`;
    const tallHead = rows
      .map((r) => `<span class="mc-grid-head${r.quiet ? " mc-grid-quiet" : ""}">${r.period}</span>`)
      .join("");
    const tallBody = cols
      .map((c) => {
        const label = `<span class="mc-grid-period mc-grid-row" title="${escapeHtml(c.help || c.label)}">${c.label}</span>`;
        return label + rows.map((r) => gridCellHtml(c, r.cells[c.key], `mc-grid-row${r.quiet ? " mc-grid-quiet" : ""}`)).join("");
      })
      .join("");
    const tall = `<span class="${cls} mc-grid-tall" style="--cols:${rows.length}">${corner}${tallHead}${tallBody}</span>`;
    return wide + tall;
  }

  const POSTURE_HELP =
    "🧱 posture — how each side is defending, read from the play-by-play (no tracking data). Duels: challenges won in its own half. Clears: clearances. Leak: opponent passes received in its box per pass that reached its final third — lower is tighter. Central: share of those entries landing in front of goal. In box: its own touches inside its own area — more means pinned back. Green is 10%+ tighter than the league’s norm, amber 10%+ looser. COMPACT / LEAKY sums those reads; EVEN when they split.";

  function postureTotals(tl, half) {
    const post = tl?.posture;
    if (!post || typeof post !== "object") return null;
    const halves = half ? [half] : ["1", "2"];
    const keys = ["duels_won", "duels_lost", "clearances", "box_actions", "entries_allowed", "central_allowed", "f3_allowed", "minutes"];
    const out = { home: {}, away: {} };
    for (const side of ["home", "away"]) {
      for (const k of keys) out[side][k] = halves.reduce((n, h) => n + Number(((post[h] || {})[side] || {})[k] || 0), 0);
    }
    return out.home.minutes || out.away.minutes ? out : null;
  }

  // One defending side's reads with a tone against the league par: 1 compact, -1 leaky, 0 even / no sample.
  function postureReads(p, par) {
    const duels = p.duels_won + p.duels_lost;
    const pct = duels ? Math.round((100 * p.duels_won) / duels) : null;
    const leak = p.f3_allowed ? p.entries_allowed / p.f3_allowed : null;
    const central = p.entries_allowed ? Math.round((100 * p.central_allowed) / p.entries_allowed) : null;
    const per45 = (n) => (p.minutes ? (45 * n) / p.minutes : null);
    const tone = (value, norm, higherIsTight, sample, minSample) => {
      if (value == null || norm == null || !norm || sample < minSample) return 0;
      const rel = value / norm;
      if (rel >= 1.1) return higherIsTight ? 1 : -1;
      if (rel <= 0.9) return higherIsTight ? -1 : 1;
      return 0;
    };
    return {
      duels: { text: pct == null ? "—" : `${pct}%`, tone: tone(pct, par?.duel_win_pct, true, duels, 4), detail: `${p.duels_won} won, ${p.duels_lost} lost` },
      clears: { text: String(p.clearances), tone: 0, detail: per45(p.clearances) == null ? "" : `${per45(p.clearances).toFixed(1)} per 45′` },
      leak: { text: leak == null ? "—" : leak.toFixed(2), tone: tone(leak, par?.porosity, false, p.f3_allowed, 4), detail: `${p.entries_allowed} into the box from ${p.f3_allowed} into the final third` },
      central: { text: central == null ? "—" : `${central}%`, tone: tone(central, par?.central_pct, false, p.entries_allowed, 3), detail: `${p.central_allowed} of ${p.entries_allowed} entries in front of goal` },
      inbox: { text: String(p.box_actions), tone: tone(per45(p.box_actions), par?.box_actions_per_45, false, p.minutes, 10), detail: per45(p.box_actions) == null ? "" : `${per45(p.box_actions).toFixed(1)} per 45′` },
    };
  }

  function postureVerdict(reads) {
    const score = reads.duels.tone + reads.leak.tone + reads.central.tone;
    if (score >= 1) return { text: "COMPACT", tone: 1 };
    if (score <= -1) return { text: "LEAKY", tone: -1 };
    return { text: "EVEN", tone: 0 };
  }

  function postureCols(par) {
    const parText = (v, suffix = "") => (v == null ? "" : ` (league ${v}${suffix})`);
    const cols = [
      { key: "duels", label: "Duels", help: `Challenges won in its own half${parText(par?.duel_win_pct, "%")}` },
      { key: "clears", label: "Clears", help: `Clearances${parText(par?.clearances_per_45, " per 45′")}` },
      { key: "leak", label: "Leak", help: `Passes into its box per pass into its final third, lower is tighter${parText(par?.porosity)}` },
      { key: "central", label: "Central", help: `Share of entries conceded that landed in front of goal${parText(par?.central_pct, "%")}` },
      { key: "inbox", label: "In box", help: `Its own touches inside its own area, more means pinned back${parText(par?.box_actions_per_45, " per 45′")}` },
    ];
    if (par) cols.push({ key: "read", label: "Read", help: "Duels, leak and central summed against the league norm" });
    return cols;
  }

  function postureCells(p, par) {
    const home = postureReads(p.home, par);
    const away = postureReads(p.away, par);
    const cells = {};
    for (const k of ["duels", "clears", "leak", "central", "inbox"]) {
      cells[k] = [home[k].text, away[k].text, home[k].tone, away[k].tone, `home ${home[k].detail} · away ${away[k].detail}`];
    }
    if (par) {
      const vh = postureVerdict(home);
      const va = postureVerdict(away);
      cells.read = [vh.text, va.text, vh.tone, va.tone];
    }
    return cells;
  }

  function chicletPostureHtml(tl, m) {
    const all = postureTotals(tl, "");
    if (!all) return "";
    const par = state.clinical?.leagues?.[m?.league_slug]?.par_posture || null;
    const rows = [{ period: "Game", cells: postureCells(all, par) }];
    for (const [half, label] of [["1", "1H"], ["2", "2H"]]) {
      const p = postureTotals(tl, half);
      if (p) rows.push({ period: label, cells: postureCells(p, par) });
    }
    return statGridHtml(postureCols(par), rows, { cls: "mc-posture", corner: "🧱", help: POSTURE_HELP });
  }

  const GRADE_HELP =
    "📈 grade — how each side is playing against what it usually has by this minute of its own past games. Goals, chances (shots incl. blocked), xG, touches in the other box and possession are each scored 0–100 against the club’s usual by now, then weighted (box 25%, goals 20%, chances 20%, xG 20%, possession 15%). 50 is exactly its usual; A 75+, B 60+, C 40+, D 25+, F below. Clubs with few archived games are pulled toward the league average.";
  const GRADE_PARTS = ["goals", "chances", "xg", "box", "possession"];
  const GRADE_PART_LABEL = { goals: "Goals", chances: "Chances", xg: "xG", box: "Box", possession: "Poss" };
  const GRADE_PART_WHAT = {
    goals: "goals scored",
    chances: "chances (shots incl. blocked)",
    xg: "xG",
    box: "touches in the other box",
    possession: "possession",
  };

  function gradeTone(score) {
    return score >= 60 ? " up" : score < 40 ? " down" : "";
  }

  function gradeNumber(key, v) {
    if (key === "xg") return Number(v).toFixed(2);
    if (key === "possession") return `${Math.round(Number(v))}%`;
    return Number.isInteger(Number(v)) ? String(Number(v)) : Number(v).toFixed(1);
  }

  function gradeBasis(g) {
    if (g.basis !== "club") return { text: "league avg", title: "No archived games for this club yet — graded against the league average" };
    const n = Number(g.games) || 0;
    return { text: `${n} ${n === 1 ? "game" : "games"}`, title: `Its usual is read from its last ${n} archived ${n === 1 ? "game" : "games"}, mixed with the league average while that history is short` };
  }

  function gradeRowHtml(side, name, g, when) {
    const key = `<i class="mc-key mc-key-${side}"></i>`;
    const team = `<span class="mc-grade-team" title="${escapeHtml(name)}">${key}${escapeHtml(name)}</span>`;
    if (!g) {
      return `${team}<span class="mc-grade-mark none">—</span>${GRADE_PARTS.map(() => `<span class="mc-grade-part"></span>`).join("")}<span class="mc-grade-basis">no history</span>`;
    }
    const mark = `<span class="mc-grade-mark${gradeTone(g.score)}" title="${escapeHtml(`${name}: ${g.letter} · ${g.score} of 100 against its usual ${when} (50 = usual)`)}"><b>${escapeHtml(g.letter)}</b> ${g.score}</span>`;
    const byKey = Object.fromEntries((g.parts || []).map((p) => [p.key, p]));
    const parts = GRADE_PARTS.map((k) => {
      const p = byKey[k];
      if (!p) return `<span class="mc-grade-part none" title="${escapeHtml(`${GRADE_PART_LABEL[k]}: not measured in this club’s archived games yet`)}"><small>${GRADE_PART_LABEL[k]}</small>—</span>`;
      const title = `${name} ${GRADE_PART_WHAT[k]}: ${gradeNumber(k, p.actual)} so far, usually ${gradeNumber(k, p.usual)} ${when} → ${p.score} of 100 · ${Math.round(p.weight * 100)}% of the grade`;
      return `<span class="mc-grade-part${gradeTone(p.score)}" title="${escapeHtml(title)}"><small>${GRADE_PART_LABEL[k]}</small><b>${gradeNumber(k, p.actual)}</b><i>/${gradeNumber(k, p.usual)}</i></span>`;
    }).join("");
    const basis = gradeBasis(g);
    return `${team}${mark}${parts}<span class="mc-grade-basis" title="${escapeHtml(basis.title)}">${basis.text}</span>`;
  }

  // 📈 grade: each side against its own usual by this minute — sits right above the strip and the xG line graph.
  function chicletGradeHtml(tl, m) {
    const grade = tl?.grade;
    if (!grade || (!grade.home && !grade.away)) return "";
    const when = grade.final ? "over a full game" : `by ${grade.minute}′`;
    const head =
      `<span class="mc-grade-corner" title="${escapeHtml(GRADE_HELP)}">📈</span>` +
      `<span class="mc-grade-head" title="${escapeHtml(GRADE_HELP)}">Grade</span>` +
      GRADE_PARTS.map((k) => `<span class="mc-grade-head" title="${escapeHtml(`${GRADE_PART_WHAT[k]} so far / usual ${when}`)}">${GRADE_PART_LABEL[k]}</span>`).join("") +
      `<span class="mc-grade-head mc-grade-when" title="${escapeHtml(GRADE_HELP)}">vs usual ${when}</span>`;
    const home = gradeRowHtml("home", tl.home || m?.home || "Home", grade.home, when);
    const away = gradeRowHtml("away", tl.away || m?.away || "Away", grade.away, when);
    return `<span class="mc-grade" data-grade-minute="${grade.minute}">${head}${home}${away}</span>`;
  }

  function chicletStatsHtml(tl, m) {
    if (!tl) {
      return `<span class="mc-stat mc-stat-empty">shots · on target · blocked · corners · xG · box</span>`;
    }
    const xg = tl.xg || {};
    const halves = tl.counts_by_half || {};
    const h1 = halves["1h"] || {};
    const h2 = halves["2h"] || {};
    const box = boxEntryCounts(tl, "");
    const cols = box ? STAT_COLS : STAT_COLS.filter((c) => !["box", "xg_shot", "xg_box"].includes(c.key));
    const row = (period, c, xgH, xgA, half) => {
      const { cells, quiet } = chicletStatCells(c, xgH, xgA, box ? boxEntryCounts(tl, half) : null);
      return { period, cells, quiet };
    };
    const rows = [
      { ...row("Game", tl.counts, xg.home_total, xg.away_total, ""), quiet: false },
      row("1H", h1, h1.home_xg, h1.away_xg, "1"),
      row("2H", h2, h2.home_xg, h2.away_xg, "2"),
    ];
    return statGridHtml(cols, rows, { cls: "mc-stat-grid-counts" }) + chicletGoalMixHtml(tl, m) + chicletPostureHtml(tl, m) + chicletGradeHtml(tl, m);
  }

  function buildMatchChicletButton(m, selected, onSelect, withTimeline) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "match-chiclet" +
      (withTimeline ? " match-chiclet-tl" : "") +
      (selected && selected.event_id === m.event_id ? " on" : "");
    btn.setAttribute("role", "listitem");
    btn.dataset.eventId = m.event_id;
    btn.__match = m;
    btn.__onSelect = onSelect;
    const cached = withTimeline ? state.timelines?.[m.event_id] : null;
    const shown = displayedScore(m, cached);
    const reds = redCardsBySide(cached);
    const finished = isFinishedMatch(m);
    const upcoming = isUpcomingMatch(m);
    if (finished) btn.classList.add("match-chiclet-ft");
    if (upcoming) btn.classList.add("match-chiclet-pre");
    const badge = finished
      ? `<span class="mc-live-badge mc-ft-badge" title="${escapeHtml(m.clock ? `Ended at ${m.clock}` : "Full time")}"><span class="mc-clock-text">FT</span></span>`
      : upcoming
        ? `<span class="mc-live-badge mc-ko-badge" title="Kickoff"><span class="mc-clock-text">${escapeHtml(upcomingKick(m))}</span></span>`
        : `<span class="mc-live-badge"><span class="live-dot"></span><span class="mc-clock-text">${escapeHtml(m.clock || "LIVE")}</span>${cached?.added_time ? addedTimeHtml(cached, m) : ""}</span>`;
    const chartPlaceholder = upcoming
      ? `<span class="mc-stats" data-stats-for="${escapeHtml(m.event_id)}"><span class="mc-stat mc-stat-empty">waiting for kickoff</span></span>`
      : withTimeline
        ? `<span class="mc-stats" data-stats-for="${escapeHtml(m.event_id)}">${chicletStatsHtml(cached, m)}</span>
            <div class="mc-charts">
              <span class="mc-timeline" data-tl-for="${escapeHtml(m.event_id)}" aria-label="Match event timeline">${
                cached ? timelineSvg(cached) : `<span class="mc-timeline-loading">timeline…</span>`
              }</span>
              <span class="mc-xg" data-xg-for="${escapeHtml(m.event_id)}" aria-label="Expected goals versus time">${
                cached ? xgSvg(cached) : `<span class="mc-timeline-loading">xG…</span>`
              }</span>
              <span class="mc-e2e" data-e2e-for="${escapeHtml(m.event_id)}" aria-label="End-to-end opposite-box times">${
                cached ? endToEndHtml(cached, m) : `<span class="mc-timeline-loading">end-to-end…</span>`
              }</span>
              <span class="mc-territory" data-terr-for="${escapeHtml(m.event_id)}" aria-label="Territory map">${
                cached ? territorySvg(cached) : `<span class="mc-timeline-loading">territory…</span>`
              }</span>
              <span class="mc-pressure-wrap" data-press-for="${escapeHtml(m.event_id)}" aria-label="Rolling pressure versus time">${
                cached ? pressureHtml(cached) : `<span class="mc-timeline-loading">pressure…</span>`
              }</span>
              <span class="mc-share-wrap" data-poss-for="${escapeHtml(m.event_id)}" aria-label="Who had the ball, by half and minute">${
                cached ? possessionRibbonsHtml(cached) : `<span class="mc-timeline-loading">possession…</span>`
              }</span>
              <span class="mc-share-wrap" data-duel-for="${escapeHtml(m.event_id)}" aria-label="Rolling duels versus time">${
                cached ? shareClockHtml(cached, "duels", "Duels") : `<span class="mc-timeline-loading">duels…</span>`
              }</span>
            </div>`
        : "";
    btn.innerHTML = `
      <span class="mc-top">
        <span class="mc-top-left">
          ${withTimeline && !finished && !upcoming ? chicletMoveHtml() : ""}
          ${badge}
          ${finished || upcoming ? `<span class="mc-ft-when">${escapeHtml(finished ? finishedWhen(m) : upcomingWhen(m))}</span>` : ""}
        </span>
        <span class="mc-top-right">
          <span class="mc-league">${escapeHtml(m.league_chiclet)}</span>
          ${collapseToggleHtml(m.event_id)}
        </span>
      </span>
      <span class="mc-teams">
        <span class="mc-home">${teamStandingHtml(m, "home")}<span class="mc-name">${escapeHtml(shortName(m.home))}</span>${chicletRedHtml(reds.home)}<i class="mc-key mc-key-home" title="Home — green in charts"></i></span>
        <span class="mc-score"><b class="mc-score-h">${shown.home}</b><span class="mc-score-sep">–</span><b class="mc-score-a">${shown.away}</b></span>
        <span class="mc-away"><i class="mc-key mc-key-away" title="Away — blue in charts"></i>${chicletRedHtml(reds.away)}<span class="mc-name">${escapeHtml(shortName(m.away))}</span>${teamStandingHtml(m, "away")}</span>
      </span>
      <span class="mc-power" data-power-for="${escapeHtml(m.event_id)}">${clinicalRowHtml(m)}</span>
      ${withTimeline && !upcoming ? `<div class="mc-bulletin" data-bulletin-for="${escapeHtml(m.event_id)}">${cached ? chicletBulletinHtml(cached, m) : ""}</div>` : ""}
      ${withTimeline ? `<span class="mc-allowed" data-allowed-for="${escapeHtml(m.event_id)}">${allowedTableHtml(m)}</span>` : ""}
      ${chartPlaceholder}
    `;
    btn.addEventListener("click", () => {
      if (btn.__suppressClick) {
        btn.__suppressClick = false;
        return;
      }
      if (btn.__onSelect) btn.__onSelect(btn.__match);
    });
    bindCollapse(btn);
    bindChicletMove(btn);
    return btn;
  }

  function finishedWhen(m) {
    if (!m?.start) return "Full time";
    const d = new Date(m.start);
    if (Number.isNaN(d.getTime())) return "Full time";
    const today = new Date();
    const sameDay =
      d.getFullYear() === today.getFullYear() &&
      d.getMonth() === today.getMonth() &&
      d.getDate() === today.getDate();
    const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return sameDay ? `Today ${time}` : `${d.toLocaleDateString([], { weekday: "short" })} ${time}`;
  }

  function displayedScore(m, tl) {
    const boardH = Number(m?.home_score) || 0;
    const boardA = Number(m?.away_score) || 0;
    const playH = Number(tl?.home_score);
    const playA = Number(tl?.away_score);
    return {
      home: Math.max(boardH, Number.isFinite(playH) ? playH : 0),
      away: Math.max(boardA, Number.isFinite(playA) ? playA : 0),
    };
  }

  function redCardsBySide(tl) {
    const rows = (tl?.bulletin || []).filter((r) => r.kind === "red");
    return {
      home: rows.filter((r) => r.team === "home"),
      away: rows.filter((r) => r.team === "away"),
    };
  }

  function chicletRedHtml(rows) {
    if (!rows.length) return "";
    const title = rows
      .map((r) => `${r.clock || `${r.minute}'`} ${r.player || "Red card"}`)
      .join(" · ");
    const mark = rows.length > 1 ? `🟥×${rows.length}` : "🟥";
    return `<span class="mc-red" title="${escapeHtml(title)}">${mark}</span>`;
  }

  function applyChicletReds(btn, tl) {
    if (!btn) return;
    btn.querySelectorAll(".mc-red").forEach((el) => el.remove());
    const by = redCardsBySide(tl);
    const homeName = btn.querySelector(".mc-home .mc-name");
    const awayName = btn.querySelector(".mc-away .mc-name");
    if (homeName && by.home.length) homeName.insertAdjacentHTML("afterend", chicletRedHtml(by.home));
    if (awayName && by.away.length) awayName.insertAdjacentHTML("beforebegin", chicletRedHtml(by.away));
  }

  function applyChicletScore(btn, home, away) {
    if (!btn) return;
    const scoreH = btn.querySelector(".mc-score-h");
    const scoreA = btn.querySelector(".mc-score-a");
    if (!scoreH || !scoreA) return;
    const changed = scoreH.textContent !== String(home) || scoreA.textContent !== String(away);
    scoreH.textContent = String(home);
    scoreA.textContent = String(away);
    if (btn.__match) {
      btn.__match = { ...btn.__match, home_score: home, away_score: away };
    }
    if (state.selectedLive && String(state.selectedLive.event_id) === String(btn.dataset.eventId)) {
      state.selectedLive = { ...state.selectedLive, home_score: home, away_score: away };
      const title = $("#pitchTitle");
      if (title && !$("#pitchPanel")?.hidden) {
        const m = state.selectedLive;
        title.textContent = `${m.home} ${home}–${away} ${m.away} · ${matchClockLabel(m)}`;
      }
    }
    if (changed) flashGoal(btn);
  }

  function flashGoal(btn) {
    btn.classList.remove("mc-goal-flash");
    // restart the animation
    void btn.offsetWidth;
    btn.classList.add("mc-goal-flash");
    setTimeout(() => btn.classList.remove("mc-goal-flash"), 4200);
  }

  function softPatchLiveChiclets(grid, rows, selected, onSelect, opts = {}) {
    if (!grid) return false;
    const existing = [...grid.querySelectorAll(".match-chiclet[data-event-id]")];
    if (!existing.length && !rows.length) return true;
    if (existing.length !== rows.length) return false;
    const byId = new Map(existing.map((el) => [el.dataset.eventId, el]));
    for (const m of rows) {
      if (!byId.has(String(m.event_id))) return false;
    }

    const refreshTimelines = opts.refreshTimelines !== false && !!opts.withTimeline;

    for (const m of rows) {
      const btn = byId.get(String(m.event_id));
      btn.__match = m;
      btn.__onSelect = onSelect;
      btn.classList.toggle("on", !!(selected && selected.event_id === m.event_id));
      const tl = state.timelines?.[m.event_id];
      const finished = isFinishedMatch(m);
      const upcoming = isUpcomingMatch(m);
      const clockText = btn.querySelector(".mc-clock-text");
      // The 1s ticker owns the running clock; only overwrite for frozen states (HT/FT/KO)
      if (clockText && (!tl || tl.frozen || !Number.isFinite(Number(tl.elapsed_seconds)))) {
        clockText.textContent = finished ? "FT" : upcoming ? upcomingKick(m) : m.clock || "LIVE";
      }
      const shown = displayedScore(m, tl);
      applyChicletScore(btn, shown.home, shown.away);
      // The goals-per-half row follows the clock (1st half → HT → 2nd half) and the HT score.
      paintPowerRow(btn);
      paintTeamStandings(btn);
      const names = btn.querySelectorAll(".mc-teams .mc-name");
      if (names.length === 2) {
        names[0].textContent = shortName(m.home);
        names[1].textContent = shortName(m.away);
      }
      // Full-time play-by-play is static and loads lazily on scroll — never re-poll it.
      // Upcoming games have no ESPN timeline until kickoff.
      if (refreshTimelines && !finished && !upcoming) {
        loadMatchTimeline(m, btn.querySelector(".mc-timeline"), btn.querySelector(".mc-xg"), {
          quiet: true,
          force: true,
        });
      }
      bindCollapse(btn);
    }
    return true;
  }

  function liveElapsedSeconds(tl) {
    const base = Number(tl.elapsed_seconds);
    const fallback = Math.max(0, (Number(tl.minute) || 1) - 1) * 60;
    const start = Number.isFinite(base) ? base : fallback;
    if (tl.frozen) return start;
    const synced = tl._syncedAt || tl._ts || Date.now();
    return Math.max(0, Math.min(99 * 60, start + (Date.now() - synced) / 1000));
  }

  function liveNowMinutes(tl) {
    const maxM = Math.max(90, Number(tl.max_minute) || 90);
    return Math.max(0.5, Math.min(maxM, liveElapsedSeconds(tl) / 60));
  }

  function formatTickClock(seconds) {
    const s = Math.max(0, Math.floor(seconds));
    return `${Math.floor(s / 60)}'${String(s % 60).padStart(2, "0")}`;
  }

  function addedMinuteLabel(n) {
    return `+${Math.max(0, Number(n) || 0)}′`;
  }

  // Which period the running timer belongs to. Half-time still shows the 1st half.
  function addedHalfKey(m, tl) {
    const text = `${m?.detail || ""} ${m?.clock || ""} ${tl?.clock || ""}`.toLowerCase();
    if (/half\s*-?\s*time|\bht\b/.test(text)) return "1h";
    if (/2nd|second/.test(text)) return "2h";
    if (/1st|first/.test(text)) return "1h";
    const events = tl?.events || [];
    if (events.some((e) => Number(e.period) >= 2)) return "2h";
    if (events.some((e) => Number(e.period) === 1)) return "1h";
    const clockMin = parseInt(String(m?.clock || tl?.clock || ""), 10);
    const min = Number.isFinite(clockMin) ? clockMin : Number(tl?.minute) || 0;
    return min > 45 ? "2h" : "1h";
  }

  function addedTimeTitle(tl) {
    const line = (key, label) => {
      const row = tl?.added_time?.[key] || {};
      const why = row.detail ? ` — ${row.detail}` : "";
      return `${label} ${addedMinuteLabel(row.minutes)}${why}`;
    };
    return `Anticipated added time for each half, from goals, fouls, injuries, substitutions and cards. Not the official board. ${line("1h", "1H")}. ${line("2h", "2H")}.`;
  }

  function addedTimeHtml(tl, m) {
    if (!tl?.added_time) return "";
    const phase = addedHalfKey(m, tl);
    const cell = (key, label) => {
      const row = tl.added_time[key] || {};
      const on = phase === key ? " on" : "";
      return `<span class="mc-added-half${on}" data-half="${key}">${label} ${addedMinuteLabel(row.minutes)}</span>`;
    };
    return `<span class="mc-added" title="${escapeHtml(addedTimeTitle(tl))}"><span class="mc-added-kicker">est</span>${cell("1h", "1H")}${cell("2h", "2H")}</span>`;
  }

  function paintAddedTime(btn, tl) {
    if (!btn) return;
    const badge = btn.querySelector(".mc-live-badge:not(.mc-ft-badge):not(.mc-ko-badge)");
    if (!badge) return;
    if (!tl?.added_time) {
      badge.querySelector(".mc-added")?.remove();
      return;
    }
    const phase = addedHalfKey(btn.__match, tl);
    const sig = [
      tl.added_time["1h"]?.minutes,
      tl.added_time["1h"]?.detail,
      tl.added_time["2h"]?.minutes,
      tl.added_time["2h"]?.detail,
      phase,
    ].join("|");
    const existing = badge.querySelector(".mc-added");
    if (existing && existing.dataset.sig === sig) return;
    const html = addedTimeHtml(tl, btn.__match);
    if (existing) existing.outerHTML = html;
    else badge.insertAdjacentHTML("beforeend", html);
    const el = badge.querySelector(".mc-added");
    if (el) el.dataset.sig = sig;
  }

  // Per-kind lanes (distance from axis) so a busy minute stays readable:
  // shots hug the axis, corners sit furthest out, goals span the lane stack.
  const TL_LANES = { shot: 6, shot_on: 11, blocked: 16, corner: 21 };

  // A chart cut at 45' (0-0 HT tab) shows 15'/30' ticks instead of the HT mark.
  function chartAxis(tl) {
    const view = Number(tl.view_max_minute) || 0;
    const maxM = view > 0 ? view : Math.max(90, Number(tl.max_minute) || 90);
    const ticks = maxM <= 45 ? [15, 30] : [45];
    return { maxM, ticks, now: Math.min(maxM, liveNowMinutes(tl)) };
  }

  function timelineSvg(tl) {
    const W = 320;
    const H = 68;
    const pad = 10;
    const axisY = 32;
    const { maxM, ticks, now } = chartAxis(tl);
    const xAt = (m) => pad + ((Number(m) / maxM) * (W - pad * 2));
    const marks = [];
    // Same minute + side + kind → nudge horizontally instead of stacking.
    const seen = new Map();
    const nudge = (ev) => {
      const key = `${ev.minute}:${ev.team}:${ev.kind}`;
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      return n * 3.2;
    };
    for (const ev of tl.events || []) {
      const x = (Number(xAt(ev.minute)) + nudge(ev)).toFixed(1);
      const home = ev.team !== "away";
      const dir = home ? -1 : 1;
      const laneY = (kind) => axisY + dir * (TL_LANES[kind] || 8);
      const xgBit = ev.xg != null ? ` · xG ${Number(ev.xg).toFixed(2)}` : "";
      const playerBit = ev.player ? ` · ${ev.player}` : "";
      const title = `${ev.clock || ev.minute + "'"} ${ev.kind}${playerBit}${xgBit} — ${ev.text || ""}`;
      if (ev.kind === "goal") {
        const y1 = home ? axisY - 24 : axisY + 2;
        const y2 = home ? axisY - 2 : axisY + 24;
        const cy = axisY + dir * 13;
        marks.push(
          `<g class="tl-goal"><title>${escapeHtml(title)}</title><line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}"/><circle cx="${x}" cy="${cy}" r="4"/></g>`
        );
      } else if (ev.kind === "own_goal") {
        const y1 = home ? axisY - 24 : axisY + 2;
        const y2 = home ? axisY - 2 : axisY + 24;
        const cy = axisY + dir * 13;
        const labelY = (cy + dir * 9).toFixed(1);
        marks.push(
          `<g class="tl-og"><title>${escapeHtml(title)}</title><line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}"/><circle cx="${x}" cy="${cy}" r="4"/><text x="${x}" y="${labelY}" class="tl-og-label" text-anchor="middle">OG</text></g>`
        );
      } else if (ev.kind === "disallowed") {
        // A goal VAR took away: the goal's post, hollow and dashed, crossed out at the ball.
        const y1 = home ? axisY - 24 : axisY + 2;
        const y2 = home ? axisY - 2 : axisY + 24;
        const cy = axisY + dir * 13;
        const labelY = (cy + dir * 9).toFixed(1);
        const cx = Number(x);
        const varTitle = `${ev.clock || ev.minute + "'"} goal ruled out by VAR${playerBit} — ${ev.text || ""}`;
        marks.push(
          `<g class="tl-var"><title>${escapeHtml(varTitle)}</title><line x1="${x}" y1="${y1}" x2="${x}" y2="${y2}"/><circle cx="${x}" cy="${cy}" r="4"/><path d="M ${(cx - 2.4).toFixed(1)} ${(cy - 2.4).toFixed(1)} L ${(cx + 2.4).toFixed(1)} ${(cy + 2.4).toFixed(1)} M ${(cx + 2.4).toFixed(1)} ${(cy - 2.4).toFixed(1)} L ${(cx - 2.4).toFixed(1)} ${(cy + 2.4).toFixed(1)}"/><text x="${x}" y="${labelY}" class="tl-var-label" text-anchor="middle">VAR</text></g>`
        );
      } else if (ev.kind === "shot_on") {
        const grade = shotSaveGrade(ev);
        const where = ev.where ? ` · ${ev.where}` : "";
        const who = ev.keeper ? ` · ${ev.keeper}` : "";
        const sotTitle = `${ev.clock || ev.minute + "'"} ${grade === "good" ? "good save" : "routine save"}${xgBit}${where}${who}${playerBit} — ${ev.text || ""}`;
        marks.push(
          `<g class="tl-sot tl-save-${grade}"><title>${escapeHtml(sotTitle)}</title><circle cx="${x}" cy="${laneY("shot_on")}" r="${grade === "good" ? 4.2 : 3}"/></g>`
        );
      } else if (ev.kind === "blocked") {
        const y = laneY("blocked");
        marks.push(
          `<g class="tl-blocked"><title>${escapeHtml(title)}</title><rect x="${(Number(x) - 2).toFixed(1)}" y="${(y - 2).toFixed(1)}" width="4" height="4"/></g>`
        );
      } else if (ev.kind === "shot") {
        marks.push(
          `<g class="tl-shot"><title>${escapeHtml(title)}</title><circle cx="${x}" cy="${laneY("shot")}" r="2.4"/></g>`
        );
      } else if (ev.kind === "corner") {
        const y = laneY("corner");
        marks.push(
          `<g class="tl-corner"><title>${escapeHtml(title)}</title><rect x="${(Number(x) - 2.2).toFixed(1)}" y="${(y - 2.2).toFixed(1)}" width="4.4" height="4.4" transform="rotate(45 ${x} ${y})"/></g>`
        );
      }
    }
    const nowX = xAt(now).toFixed(1);
    const tickMarks = ticks
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${axisY - 6}" x2="${tx}" y2="${axisY + 6}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    return `<svg class="mc-tl-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="0 to ${maxM} minute event timeline" data-pad-l="${pad}" data-pad-r="${pad}" data-width="${W}" data-max="${maxM}">
      <line x1="${pad}" y1="${axisY}" x2="${W - pad}" y2="${axisY}" class="tl-axis"/>
      <line x1="${pad}" y1="${axisY}" x2="${nowX}" y2="${axisY}" class="tl-progress"/>
      ${tickMarks}
      <text x="${pad}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - pad}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
      <line x1="${nowX}" y1="4" x2="${nowX}" y2="${H - 14}" class="tl-now"/>
      ${marks.join("")}
    </svg>`;
  }

  function xgSeriesPath(series, xAt, yAt, nowM) {
    const pts = series || [];
    if (!pts.length) return "";
    const parts = [];
    let lastY = yAt(0);
    parts.push(`M ${xAt(0).toFixed(1)} ${lastY.toFixed(1)}`);
    for (const p of pts) {
      if (p.minute === 0) {
        lastY = yAt(p.cumulative);
        continue;
      }
      const x = xAt(Math.min(nowM, p.minute));
      parts.push(`L ${x.toFixed(1)} ${lastY.toFixed(1)}`);
      lastY = yAt(p.cumulative);
      parts.push(`L ${x.toFixed(1)} ${lastY.toFixed(1)}`);
    }
    parts.push(`L ${xAt(nowM).toFixed(1)} ${lastY.toFixed(1)}`);
    return parts.join(" ");
  }

  // A kept shot on target. Good once the chance is worth this much xG; under it, routine.
  const GOOD_SAVE_XG = 0.15;

  function shotSaveGrade(ev) {
    if (!ev || ev.kind !== "shot_on") return "";
    if (ev.save === "good" || ev.save === "routine") return ev.save;
    const xg = Number(ev.xg);
    return Number.isFinite(xg) && xg >= GOOD_SAVE_XG ? "good" : "routine";
  }

  function sotReadHtml(tl) {
    const shots = (tl?.events || []).filter((e) => e.kind === "shot_on");
    if (!shots.length) return "";
    const sides = {
      home: { good: 0, routine: 0, xg: 0, keeper: "" },
      away: { good: 0, routine: 0, xg: 0, keeper: "" },
    };
    for (const ev of shots) {
      const faced = ev.team === "home" ? "away" : "home";
      const grade = shotSaveGrade(ev);
      if (!sides[faced] || (grade !== "good" && grade !== "routine")) continue;
      sides[faced][grade] += 1;
      sides[faced].xg += Number(ev.xg) || 0;
      if (ev.keeper && !sides[faced].keeper) sides[faced].keeper = ev.keeper;
    }
    const bit = (side) => {
      const row = sides[side];
      if (!row.good && !row.routine) return "";
      const club = shortName(side === "away" ? tl.away || "Away" : tl.home || "Home");
      const who = row.keeper || `${club} keeper`;
      const parts = [];
      if (row.good) parts.push(`${row.good} good`);
      if (row.routine) parts.push(`${row.routine} routine`);
      return `${who} ${parts.join(" · ")} · ${row.xg.toFixed(2)} xG kept out`;
    };
    const line = [bit("home"), bit("away")].filter(Boolean).join(" · ");
    if (!line) return "";
    const title = `Shots on target the keeper held. A good save stopped a chance worth ${GOOD_SAVE_XG.toFixed(2)} xG or more; a routine save is under that. xG kept out is the sum of those saved chances. Goals are not saves.`;
    return `<p class="mc-sot-read" title="${escapeHtml(title)}"><span class="mc-sot-kicker">saves</span> ${escapeHtml(line)}</p>`;
  }

  const XG_PEN_OUTCOME = { scored: "IN", saved: "SAVE", missed: "MISS", no_penalty: "NO" };

  function xgRedMarks(tl, xAt, yTop, y0, nowM, W) {
    const cards = tl.red_cards || [];
    if (!cards.length) return "";
    const marks = [];
    for (const c of cards) {
      if (c.minute == null || Number(c.minute) > nowM + 0.02) continue;
      const team = c.team === "away" ? "away" : "home";
      const x = xAt(c.minute).toFixed(1);
      const nearEnd = Number(x) > W - 40;
      const labelX = (Number(x) + (nearEnd ? -3 : 3)).toFixed(1);
      const why = c.second_yellow ? "second yellow" : "red card";
      const who = c.player ? ` · ${c.player}` : "";
      const title = `${c.clock || c.minute + "'"} ${why}${who}${c.text ? " — " + c.text : ""}`;
      marks.push(
        `<g class="xg-red ${team}"><title>${escapeHtml(title)}</title><line x1="${x}" y1="${yTop}" x2="${x}" y2="${y0}"/><text x="${labelX}" y="22" class="xg-red-label" text-anchor="${nearEnd ? "end" : "start"}">RED</text></g>`
      );
    }
    return marks.join("");
  }

  function xgPenaltyMarks(tl, xAt, yTop, y0, nowM, W) {
    const pens = tl.penalties || [];
    if (!pens.length) return "";
    const marks = [];
    const anchorAt = (x) => (Number(x) > W - 36 ? "end" : "middle");
    for (const p of pens) {
      if (p.minute == null || Number(p.minute) > nowM + 0.02) continue;
      const team = p.team === "away" ? "away" : "home";
      const check = p.phase === "check";
      const startX = xAt(p.minute).toFixed(1);
      const startLabel = check ? "VAR" : "PEN";
      const startWhy = check ? "penalty being checked" : "penalty given";
      const startTitle = `${p.clock || p.minute + "'"} ${startWhy}${p.text ? " — " + p.text : ""}`;
      marks.push(
        `<g class="xg-pen xg-pen-start ${check ? "check" : "given"} ${team}"><title>${escapeHtml(startTitle)}</title><line x1="${startX}" y1="${yTop}" x2="${startX}" y2="${y0}"/><text x="${startX}" y="11" class="xg-pen-label" text-anchor="${anchorAt(startX)}">${startLabel}</text></g>`
      );
      if (!p.outcome || p.outcome_minute == null || Number(p.outcome_minute) > nowM + 0.02) continue;
      const sameMin = Math.abs(Number(p.outcome_minute) - Number(p.minute)) < 0.51;
      const outX = (sameMin ? xAt(p.minute) : xAt(p.outcome_minute)).toFixed(1);
      const outLabel = XG_PEN_OUTCOME[p.outcome] || String(p.outcome).replace("_", " ");
      const outTitle = `${p.outcome_clock || p.outcome_minute + "'"} ${String(p.outcome).replace("_", " ")}${p.outcome_text ? " — " + p.outcome_text : ""}`;
      const outLine = sameMin ? "" : `<line x1="${outX}" y1="${yTop}" x2="${outX}" y2="${y0}"/>`;
      marks.push(
        `<g class="xg-pen xg-pen-out ${escapeHtml(String(p.outcome))} ${team}"><title>${escapeHtml(outTitle)}</title>${outLine}<text x="${outX}" y="${Number(y0) - 4}" class="xg-pen-label" text-anchor="${anchorAt(outX)}">${escapeHtml(outLabel)}</text></g>`
      );
    }
    return marks.join("");
  }

  function xgSvg(tl) {
    const W = 320;
    const H = 110;
    const padL = 28;
    const padR = 10;
    const padT = 16;
    const padB = 18;
    const { maxM, ticks, now } = chartAxis(tl);
    const xg = tl.xg || { home: [], away: [], home_total: 0, away_total: 0 };
    const yMax = Math.max(0.5, xg.home_total || 0, xg.away_total || 0) * 1.15;
    const xAt = (m) => padL + ((Number(m) / maxM) * (W - padL - padR));
    const yAt = (v) => padT + ((yMax - Number(v)) / yMax) * (H - padT - padB);
    const homePath = xgSeriesPath(xg.home, xAt, yAt, now);
    const awayPath = xgSeriesPath(xg.away, xAt, yAt, now);
    const nowX = xAt(now).toFixed(1);
    const y0 = yAt(0).toFixed(1);
    const yMid = yAt(yMax / 2).toFixed(1);
    const yTop = yAt(yMax).toFixed(1);
    const tickMarks = ticks
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${y0}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    const svg = `<svg class="mc-xg-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Expected goals versus game time, with red cards, penalty given or VAR check, and the outcome" data-pad-l="${padL}" data-pad-r="${padR}" data-width="${W}" data-max="${maxM}">
      <text x="4" y="${Number(yTop) + 3}" class="tl-label">${yMax.toFixed(1)}</text>
      <text x="4" y="${Number(yMid) + 3}" class="tl-label">${(yMax / 2).toFixed(1)}</text>
      <text x="4" y="${Number(y0) + 3}" class="tl-label">0</text>
      <line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" class="tl-grid"/>
      <line x1="${padL}" y1="${yMid}" x2="${W - padR}" y2="${yMid}" class="tl-grid"/>
      <line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" class="tl-axis"/>
      ${tickMarks}
      ${xgRedMarks(tl, xAt, yTop, y0, now, W)}
      ${xgPenaltyMarks(tl, xAt, yTop, y0, now, W)}
      <line x1="${nowX}" y1="${padT}" x2="${nowX}" y2="${y0}" class="tl-now"/>
      ${homePath ? `<path d="${homePath}" class="xg-home" fill="none"/>` : ""}
      ${awayPath ? `<path d="${awayPath}" class="xg-away" fill="none"/>` : ""}
      <text x="${padL}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - padR}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
      <text x="${W - padR}" y="11" class="tl-xg-total" text-anchor="end">xG <tspan class="tl-xg-h">${Number(xg.home_total || 0).toFixed(2)}</tspan>–<tspan class="tl-xg-a">${Number(xg.away_total || 0).toFixed(2)}</tspan></text>
    </svg>`;
    return svg + sotReadHtml(tl);
  }

  function endToEndGap(minutes) {
    const s = Math.max(0, Math.round(Number(minutes) * 60));
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (!m) return `${r}s`;
    return r ? `${m}'${String(r).padStart(2, "0")}` : `${m}'`;
  }

  function endToEndEvents(block) {
    const rows = [];
    for (const p of block?.home || []) {
      if (p.minute) rows.push({ ...p, team: "home" });
    }
    for (const p of block?.away || []) {
      if (p.minute) rows.push({ ...p, team: "away" });
    }
    rows.sort((a, b) => a.minute - b.minute);
    return rows;
  }

  function endToEndSvg(tl) {
    const W = 640;
    const H = 96;
    const padL = 62;
    const padR = 10;
    const padT = 14;
    const padB = 18;
    const { maxM, ticks, now } = chartAxis(tl);
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const rail = (name) => (name.length > 8 ? `${name.slice(0, 7)}…` : name);
    const xAt = (m) => padL + ((Number(m) / maxM) * (W - padL - padR));
    const yHome = padT + 8;
    const yAway = H - padB - 8;
    const yFor = (box) => (box === "R" ? yAway : yHome);
    const nowX = xAt(now).toFixed(1);
    const events = endToEndEvents(tl.end_to_end).filter((p) => p.minute <= now + 0.02);
    const pts = events.map((p) => `${xAt(p.minute).toFixed(1)} ${yFor(p.box).toFixed(1)}`);
    const tickMarks = ticks
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${yHome}" x2="${tx}" y2="${yAway}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    const dots = events
      .map((p, i) => {
        const x = xAt(p.minute).toFixed(1);
        const y = yFor(p.box).toFixed(1);
        const where = p.box === "R" ? `${awayName} box` : `${homeName} box`;
        const who = p.team === "away" ? awayName : homeName;
        const prev = i > 0 ? events[i - 1] : null;
        const gap = prev ? ` · ${endToEndGap(p.minute - prev.minute)} since the last box` : "";
        const same = prev && prev.box === p.box ? " · same end" : prev ? " · other box" : "";
        const title = `${p.clock || p.minute + "'"} · ${where} · ${who} touch${gap}${same}`;
        const cls = p.team === "away" ? "e2e-a" : "e2e-h";
        return `<g class="e2e-mark ${cls}"><title>${escapeHtml(title)}</title><circle cx="${x}" cy="${y}" r="3.4"/></g>`;
      })
      .join("");
    return `<svg class="mc-e2e-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Penalty boxes versus time. Top is the home box, bottom is the away box. Across is the minute." data-pad-l="${padL}" data-pad-r="${padR}" data-width="${W}" data-max="${maxM}">
      <text x="${padL - 6}" y="${yHome + 3}" class="tl-label tl-xg-h" text-anchor="end">${escapeHtml(rail(homeName))}</text>
      <text x="${padL - 6}" y="${yAway + 3}" class="tl-label tl-xg-a" text-anchor="end">${escapeHtml(rail(awayName))}</text>
      <line x1="${padL}" y1="${yHome}" x2="${W - padR}" y2="${yHome}" class="e2e-rail"/>
      <line x1="${padL}" y1="${yAway}" x2="${W - padR}" y2="${yAway}" class="e2e-rail"/>
      ${tickMarks}
      <line x1="${nowX}" y1="${yHome - 6}" x2="${nowX}" y2="${yAway + 6}" class="tl-now"/>
      ${pts.length > 1 ? `<path d="M ${pts.join(" L ")}" class="e2e-link" fill="none"/>` : ""}
      ${dots}
      <text x="${padL}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - padR}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
    </svg>`;
  }

  function endToEndHtml(tl, m) {
    if (!tl) return "";
    const match = m || {
      event_id: tl.event_id,
      league_slug: tl.league_slug,
      home: tl.home,
      away: tl.away,
    };
    return `<span class="mc-e2e-block">
      <span class="mc-pressure-head">Box to box · top is the home penalty box, bottom is the away box · only the other team’s touch in that box · a team in its own box is left off · across is time · a flat line is the same end, a slope is the other box and how wide it is is how long it took</span>
      ${boxRateRowHtml(match, tl)}
      ${endToEndSvg(tl)}
    </span>`;
  }

  function pressureHeadline(tl) {
    const p = tl.pressure;
    if (!p || p.label === "quiet") return "";
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const win = `last ${p.window || 15}'`;
    if (p.leader === "home") return `${homeName} pressing high — ${awayName} pinned back (${win})`;
    if (p.leader === "away") return `${awayName} pressing high — ${homeName} pinned back (${win})`;
    return "";
  }

  function pressureSeriesRuns(series) {
    const runs = [];
    let run = [];
    for (const p of series || []) {
      if (p.home == null) {
        if (run.length) {
          runs.push(run);
          run = [];
        }
        continue;
      }
      run.push(p);
    }
    if (run.length) runs.push(run);
    return runs;
  }

  function pressureSeriesSvg(tl) {
    const p = tl.pressure;
    const series = p?.series || [];
    const W = 640;
    const H = 92;
    const padL = 28;
    const padR = 10;
    const padT = 12;
    const padB = 18;
    const { maxM, now } = chartAxis(tl);
    const ticks = maxM <= 45 ? [15, 30] : [15, 30, 45, 60, 75];
    const xAt = (m) => padL + ((Number(m) / maxM) * (W - padL - padR));
    const yAt = (v) => padT + ((1 - Number(v)) * (H - padT - padB));
    const nowX = xAt(now).toFixed(1);
    const y0 = yAt(0).toFixed(1);
    const yMid = yAt(0.5).toFixed(1);
    const yTop = yAt(1).toFixed(1);
    const runs = pressureSeriesRuns(series);
    const homeAreas = [];
    const awayAreas = [];
    const lines = [];
    for (const run of runs) {
      const x0 = xAt(run[0].minute).toFixed(1);
      const xN = xAt(run[run.length - 1].minute).toFixed(1);
      const homePts = run.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.home).toFixed(1)}`);
      homeAreas.push(`<path class="press-fill-h" d="M ${x0} ${y0} L ${homePts.join(" L ")} L ${xN} ${y0} Z"/>`);
      awayAreas.push(`<path class="press-fill-a" d="M ${x0} ${yAt(run[0].home).toFixed(1)} L ${homePts.join(" L ")} L ${xN} ${yTop} L ${x0} ${yTop} Z"/>`);
      lines.push(`<path class="press-line" d="M ${homePts.join(" L ")}" fill="none"/>`);
    }
    const tickMarks = ticks
      .filter((t) => t < maxM)
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${y0}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    const tips = series
      .filter((pt) => pt.home != null && (pt.minute % 5 === 0 || pt.minute === series[series.length - 1].minute))
      .map((pt) => {
        const x = xAt(pt.minute);
        const w = Math.max(6, (W - padL - padR) / maxM);
        const hPct = Math.round(pt.home * 100);
        const aPct = Math.max(0, 100 - hPct);
        const who =
          pt.leader === "home"
            ? `${shortName(tl.home || "Home")} pressing`
            : pt.leader === "away"
              ? `${shortName(tl.away || "Away")} pressing`
              : "even";
        const ft = pt.final_third || {};
        return `<rect x="${(x - w / 2).toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${(H - padT - padB).toFixed(1)}" class="press-hit" aria-hidden="true"><title>${pt.minute}' · ${escapeHtml(shortName(tl.home || "Home"))} ${hPct}% · ${escapeHtml(shortName(tl.away || "Away"))} ${aPct}% · ${escapeHtml(who)} · ${ft.home || 0}–${ft.away || 0} final-third</title></rect>`;
      })
      .join("");
    const readable = runs.length > 0;
    return `<svg class="mc-press-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Rolling ${p?.window || 15} minute pressure versus game time">
      <text x="4" y="${Number(yTop) + 3}" class="tl-label tl-xg-h">H</text>
      <text x="4" y="${Number(yMid) + 3}" class="tl-label">50</text>
      <text x="4" y="${Number(y0) + 3}" class="tl-label tl-xg-a">A</text>
      <line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" class="tl-grid"/>
      <line x1="${padL}" y1="${yMid}" x2="${W - padR}" y2="${yMid}" class="press-mid"/>
      <line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" class="tl-axis"/>
      ${tickMarks}
      <line x1="${nowX}" y1="${padT}" x2="${nowX}" y2="${y0}" class="tl-now"/>
      ${readable ? awayAreas.join("") + homeAreas.join("") + lines.join("") : ""}
      ${tips}
      <text x="${padL}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - padR}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
    </svg>`;
  }

  function pressureHtml(tl) {
    const p = tl.pressure;
    if (!p) return "";
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const win = p.window || 15;
    const chart = pressureSeriesSvg(tl);
    if (p.label === "quiet" || p.share?.home == null) {
      return `<span class="mc-pressure">
        <span class="mc-pressure-head">Pressure · last ${win}'</span>
        <span class="mc-pressure-meta">Reading the last ${win}'…</span>
        ${chart}
      </span>`;
    }
    const h = Math.round(p.share.home * 100);
    const a = Math.max(0, 100 - h);
    const lead = p.leader === "home" ? p.home : p.leader === "away" ? p.away : null;
    const leadName = p.leader === "home" ? homeName : awayName;
    const meta = lead
      ? `${escapeHtml(leadName)} · ${lead.final_third} final-third · ${lead.box} in box · ${lead.corners} corners · ${lead.shots} shots`
      : `Even — ${p.home.final_third} vs ${p.away.final_third} final-third actions`;
    return `<span class="mc-pressure${p.leader ? ` lead-${p.leader}` : ""}">
      <span class="mc-pressure-head">Pressure · last ${win}' · graph is that window at every minute</span>
      <span class="mc-pressure-row">
        <b class="mc-pressure-h">${h}%</b>
        <span class="mc-pressure-bar" aria-hidden="true">
          <i class="mc-pressure-seg-h" style="width:${h}%"></i>
          <i class="mc-pressure-seg-a" style="width:${a}%"></i>
        </span>
        <b class="mc-pressure-a">${a}%</b>
      </span>
      ${chart}
      <span class="mc-pressure-meta">${meta}</span>
    </span>`;
  }

  function shareSeriesSvg(tl, clock, title) {
    const series = clock?.series || [];
    const W = 640;
    const H = 92;
    const padL = 28;
    const padR = 10;
    const padT = 12;
    const padB = 18;
    const { maxM, now } = chartAxis(tl);
    const ticks = maxM <= 45 ? [15, 30] : [15, 30, 45, 60, 75];
    const xAt = (m) => padL + ((Number(m) / maxM) * (W - padL - padR));
    const yAt = (v) => padT + ((1 - Number(v)) * (H - padT - padB));
    const nowX = xAt(now).toFixed(1);
    const y0 = yAt(0).toFixed(1);
    const yMid = yAt(0.5).toFixed(1);
    const yTop = yAt(1).toFixed(1);
    const runs = pressureSeriesRuns(series);
    const homeLines = [];
    const awayLines = [];
    for (const run of runs) {
      const homePts = run.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.home).toFixed(1)}`);
      const awayPts = run.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.away != null ? pt.away : 1 - pt.home).toFixed(1)}`);
      homeLines.push(`<path class="share-line-h" d="M ${homePts.join(" L ")}" fill="none"/>`);
      awayLines.push(`<path class="share-line-a" d="M ${awayPts.join(" L ")}" fill="none"/>`);
    }
    const tickMarks = ticks
      .filter((t) => t < maxM)
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${y0}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    const tips = series
      .filter((pt) => pt.home != null && (pt.minute % 5 === 0 || pt.minute === series[series.length - 1].minute))
      .map((pt) => {
        const x = xAt(pt.minute);
        const w = Math.max(6, (W - padL - padR) / maxM);
        const hPct = Math.round(pt.home * 100);
        const aPct = Math.max(0, 100 - hPct);
        const who =
          pt.leader === "home"
            ? `${shortName(tl.home || "Home")} ahead`
            : pt.leader === "away"
              ? `${shortName(tl.away || "Away")} ahead`
              : "even";
        const counts = pt.counts || {};
        return `<rect x="${(x - w / 2).toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${(H - padT - padB).toFixed(1)}" class="press-hit" aria-hidden="true"><title>${pt.minute}' · ${escapeHtml(shortName(tl.home || "Home"))} ${hPct}% · ${escapeHtml(shortName(tl.away || "Away"))} ${aPct}% · ${escapeHtml(who)} · ${counts.home || 0}–${counts.away || 0}</title></rect>`;
      })
      .join("");
    const readable = runs.length > 0;
    return `<svg class="mc-share-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Rolling ${clock?.window || 15} minute ${escapeHtml(title.toLowerCase())} versus game time">
      <text x="4" y="${Number(yTop) + 3}" class="tl-label">100</text>
      <text x="4" y="${Number(yMid) + 3}" class="tl-label">50</text>
      <text x="4" y="${Number(y0) + 3}" class="tl-label">0</text>
      <line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" class="tl-grid"/>
      <line x1="${padL}" y1="${y0}" x2="${W - padR}" y2="${y0}" class="tl-axis"/>
      ${tickMarks}
      <line x1="${nowX}" y1="${padT}" x2="${nowX}" y2="${y0}" class="tl-now"/>
      <line x1="${padL}" y1="${yMid}" x2="${W - padR}" y2="${yMid}" class="share-line-mid"/>
      ${readable ? homeLines.join("") + awayLines.join("") : ""}
      ${tips}
      <text x="${padL}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - padR}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
    </svg>`;
  }

  function possessionHalfPcts(half) {
    const sh = half?.share;
    if (sh?.home != null) {
      const home = Math.round(Number(sh.home) * 100);
      return { home, away: Math.max(0, 100 - home) };
    }
    const m = half?.minutes || {};
    const h = Number(m.home) || 0;
    const a = Number(m.away) || 0;
    const t = h + a;
    if (!t) return null;
    const home = Math.round((h / t) * 100);
    return { home, away: Math.max(0, 100 - home) };
  }

  function possessionPctLabels(half, barY, barH, padL, padR, W) {
    const pct = possessionHalfPcts(half);
    if (!pct) return "";
    const chipW = 30;
    const gap = 4;
    const y = barY + barH / 2 + 3.5;
    const home =
      pct.home > 0
        ? `<rect class="poss-chip poss-home" x="${(padL - gap - chipW).toFixed(1)}" y="${barY}" width="${chipW}" height="${barH}" rx="2"/>
      <text class="poss-pct poss-pct-home" x="${(padL - gap - chipW / 2).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${pct.home}%</text>`
        : "";
    const away =
      pct.away > 0
        ? `<rect class="poss-chip poss-away" x="${(W - padR + gap).toFixed(1)}" y="${barY}" width="${chipW}" height="${barH}" rx="2"/>
      <text class="poss-pct poss-pct-away" x="${(W - padR + gap + chipW / 2).toFixed(1)}" y="${y.toFixed(1)}" text-anchor="middle">${pct.away}%</text>`
        : "";
    return home + away;
  }

  function possessionRibbonSvg(tl, half, label) {
    const W = 640;
    const H = 34;
    const padL = 62;
    const padR = 42;
    const barY = 4;
    const barH = 16;
    const lo = Number(half?.from) || 0;
    const hi = Number(half?.to) || lo + 45;
    const span = Math.max(1, hi - lo);
    const xAt = (m) => padL + ((Math.max(lo, Math.min(hi, Number(m))) - lo) / span) * (W - padL - padR);
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const pct = possessionHalfPcts(half);
    const segs = (half?.spells || [])
      .map((sp) => {
        const x1 = xAt(sp.from);
        const x2 = xAt(sp.to);
        const w = Math.max(1.2, x2 - x1);
        const who = sp.side === "home" ? homeName : awayName;
        const f = Math.round(sp.from);
        const t = Math.round(sp.to);
        const when = f === t ? `${f}'` : `${f}'–${t}'`;
        const share = pct ? ` · ${pct[sp.side]}% this half` : "";
        return `<rect class="poss-seg poss-${sp.side}" x="${x1.toFixed(1)}" y="${barY}" width="${w.toFixed(1)}" height="${barH}"><title>${escapeHtml(when)} · ${escapeHtml(who)} on the ball${escapeHtml(share)}</title></rect>`;
      })
      .join("");
    const ticks = [15, 30]
      .map((off) => {
        const tx = xAt(lo + off).toFixed(1);
        return `<line x1="${tx}" y1="${barY}" x2="${tx}" y2="${barY + barH}" class="poss-tick"/>
      <text x="${tx}" y="${H - 3}" class="tl-label" text-anchor="middle">${lo + off}'</text>`;
      })
      .join("");
    const now = Number(half?.now);
    const nowMark =
      Number.isFinite(now) && now > lo && now < hi
        ? `<line x1="${xAt(now).toFixed(1)}" y1="${barY - 2}" x2="${xAt(now).toFixed(1)}" y2="${barY + barH + 2}" class="tl-now"/>`
        : "";
    const labels = possessionPctLabels(half, barY, barH, padL, padR, W);
    const ariaPct = pct ? ` · ${shortName(tl.home || "Home")} ${pct.home}% · ${shortName(tl.away || "Away")} ${pct.away}%` : "";
    return `<svg class="mc-poss-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${escapeHtml(label)} possession, who had the ball by minute${escapeHtml(ariaPct)}">
      <text x="3" y="${barY + barH - 3}" class="poss-half">${escapeHtml(label)}</text>
      <rect class="poss-track" x="${padL}" y="${barY}" width="${W - padL - padR}" height="${barH}" rx="2"/>
      ${segs}
      ${ticks}
      ${nowMark}
      ${labels}
      <text x="${padL}" y="${H - 3}" class="tl-label">${lo}'</text>
      <text x="${W - padR}" y="${H - 3}" class="tl-label" text-anchor="end">${hi}'</text>
    </svg>`;
  }

  function possessionHalfMeta(tl, half) {
    if (!half || !(half.spells || []).length) return "waiting for the ball…";
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const m = half.minutes || {};
    const h = Math.round(Number(m.home) || 0);
    const a = Math.round(Number(m.away) || 0);
    const flips = Number(half.flips) || 0;
    const pct = possessionHalfPcts(half);
    const hPct = pct ? ` ${pct.home}%` : "";
    const aPct = pct ? ` ${pct.away}%` : "";
    return `${homeName} ${h}′${hPct} · ${awayName} ${a}′${aPct} · ${flips} ${flips === 1 ? "change" : "changes"}`;
  }

  function intensityKmWords(km) {
    const n = Number(km);
    if (!Number.isFinite(n) || n <= 0) return "0 km";
    const mi = n * 0.621371;
    const k = n >= 10 ? n.toFixed(1) : n.toFixed(2);
    const m = mi >= 10 ? mi.toFixed(1) : mi.toFixed(2);
    return `${k} km · ${m} mi`;
  }

  function intensityLeagueWords(league) {
    if (!league) return "league par";
    const n = Number(league.games) || 0;
    if (league.source === "league" && n) return `league · ${n} game${n === 1 ? "" : "s"}`;
    if (league.source === "archive" && n) return `archive · ${n} game${n === 1 ? "" : "s"}`;
    return "typical game (no archive yet)";
  }

  function intensityYScale(block) {
    // Pin the league mean in the vertical middle so a hot half sits above
    // the dashed line and a quiet one below — the old 0–1 scale parked
    // typical readings (0.6–1.0) against the top of the plot.
    const PRIOR = 0.33;
    const MIN_SPAN = 0.18;
    const league = (block && block.league) || {};
    const rawMid = Number(league.mean);
    const center = Number.isFinite(rawMid) && rawMid > 0 ? rawMid : PRIOR;
    const scores = [];
    for (const pt of block?.series || []) {
      const v = Number(pt.score);
      if (Number.isFinite(v)) scores.push(v);
    }
    if (Array.isArray(league.series)) {
      for (const v of league.series) {
        const n = Number(v);
        if (Number.isFinite(n)) scores.push(n);
      }
    }
    let span = MIN_SPAN;
    for (const v of scores) span = Math.max(span, Math.abs(v - center));
    return { center, lo: center - span, hi: center + span, span };
  }

  function intensityYAt(v, scale, padT, innerH) {
    const t = (Number(v) - scale.lo) / (scale.hi - scale.lo || 1);
    return padT + (1 - Math.max(0, Math.min(1, t))) * innerH;
  }

  function intensitySvg(tl) {
    const block = tl.intensity;
    const series = block?.series || [];
    const W = 640;
    const H = 88;
    const padL = 28;
    const padR = 10;
    const padT = 12;
    const padB = 18;
    const innerH = H - padT - padB;
    const { maxM, now } = chartAxis(tl);
    const ticks = maxM <= 45 ? [15, 30] : [15, 30, 45, 60, 75];
    const scale = intensityYScale(block);
    const xAt = (m) => padL + ((Number(m) / maxM) * (W - padL - padR));
    const yAt = (v) => intensityYAt(v, scale, padT, innerH);
    const nowX = xAt(now).toFixed(1);
    const yBot = yAt(scale.lo).toFixed(1);
    const yMid = yAt(scale.center).toFixed(1);
    const yTop = yAt(scale.hi).toFixed(1);
    const pts = series.filter((pt) => pt.score != null);
    const gamePath = pts.length
      ? `<path class="int-line" d="M ${pts.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.score).toFixed(1)}`).join(" L ")}" fill="none"/>
      <path class="int-fill" d="M ${xAt(pts[0].minute).toFixed(1)} ${yMid} L ${pts.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.score).toFixed(1)}`).join(" L ")} L ${xAt(pts[pts.length - 1].minute).toFixed(1)} ${yMid} Z"/>`
      : "";
    const league = block?.league || {};
    const lSeries = Array.isArray(league.series) ? league.series : null;
    let leaguePath = "";
    if (lSeries && lSeries.length) {
      const lpts = lSeries
        .map((v, i) => ({ minute: i + 1, score: v }))
        .filter((pt) => pt.minute <= maxM);
      if (lpts.length) {
        leaguePath = `<path class="int-league" d="M ${lpts.map((pt) => `${xAt(pt.minute).toFixed(1)} ${yAt(pt.score).toFixed(1)}`).join(" L ")}" fill="none"/>`;
      }
    } else if (league.mean != null) {
      leaguePath = `<line class="int-league" x1="${padL}" y1="${yMid}" x2="${W - padR}" y2="${yMid}"/>`;
    }
    const tickMarks = ticks
      .filter((t) => t < maxM)
      .map((t) => {
        const tx = xAt(t).toFixed(1);
        return `<line x1="${tx}" y1="${padT}" x2="${tx}" y2="${yBot}" class="tl-ht"/>
      <text x="${tx}" y="${H - 4}" class="tl-label" text-anchor="middle">${t}'</text>`;
      })
      .join("");
    const tips = pts
      .filter((pt) => pt.minute % 5 === 0 || pt.minute === pts[pts.length - 1].minute)
      .map((pt) => {
        const x = xAt(pt.minute);
        const w = Math.max(6, (W - padL - padR) / maxM);
        const vs = league.mean != null ? ` · league ${Math.round(Number(league.mean) * 100)}` : "";
        return `<rect x="${(x - w / 2).toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${(H - padT - padB).toFixed(1)}" class="press-hit" aria-hidden="true"><title>${pt.minute}' · intensity ${Math.round(pt.score * 100)} · ${pt.swings || 0} end-to-end · ball ${Number(pt.ball_km || 0).toFixed(2)} km${vs}</title></rect>`;
      })
      .join("");
    return `<svg class="mc-int-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Game intensity versus league average">
      <text x="4" y="${Number(yTop) + 3}" class="tl-label">hot</text>
      <text x="4" y="${Number(yMid) + 3}" class="tl-label">league</text>
      <text x="4" y="${Number(yBot) + 3}" class="tl-label">calm</text>
      <line x1="${padL}" y1="${yTop}" x2="${W - padR}" y2="${yTop}" class="tl-grid"/>
      <line x1="${padL}" y1="${yMid}" x2="${W - padR}" y2="${yMid}" class="tl-grid"/>
      <line x1="${padL}" y1="${yBot}" x2="${W - padR}" y2="${yBot}" class="tl-axis"/>
      ${tickMarks}
      <line x1="${nowX}" y1="${padT}" x2="${nowX}" y2="${yBot}" class="tl-now"/>
      ${leaguePath}
      ${gamePath}
      ${tips}
      <text x="${padL}" y="${H - 4}" class="tl-label">0'</text>
      <text x="${W - padR}" y="${H - 4}" class="tl-label" text-anchor="end">${maxM}'</text>
    </svg>`;
  }

  function intensityHtml(tl) {
    const block = tl?.intensity;
    if (!block) return "";
    const win = block.window || 5;
    const league = block.league || {};
    const here = Math.round((Number(block.score) || 0) * 100);
    const par = league.mean != null ? Math.round(Number(league.mean) * 100) : null;
    const vs =
      par == null
        ? ""
        : here > par + 8
          ? "hotter than the league"
          : here < par - 8
            ? "quieter than the league"
            : "about league pace";
    const swings = Number(block.swings) || 0;
    const meta = `${escapeHtml(block.label || "reading")} · last ${win}' · ${swings} end-to-end · ball ${escapeHtml(intensityKmWords(block.ball_km))} · this ${here}${par != null ? ` vs ${par}` : ""}${vs ? ` · ${vs}` : ""}`;
    const foot = `Ball ${escapeHtml(intensityKmWords(block.ball_km_total))} this game · ESPN has no player GPS, so this is the ball's path, not miles run · ${escapeHtml(intensityLeagueWords(league))}`;
    return `<span class="mc-intensity">
      <span class="mc-pressure-head">Intensity · end-to-end + ball travel · league average through the middle · <i class="int-key int-game"></i> this game <i class="int-key int-par"></i> ${escapeHtml(intensityLeagueWords(league))}</span>
      ${intensitySvg(tl)}
      <span class="mc-pressure-meta">${meta}</span>
      <span class="mc-pressure-meta">${foot}</span>
    </span>`;
  }

  function possessionRibbonsHtml(tl) {
    const sp = tl?.possession_spells;
    if (!sp) return intensityHtml(tl);
    const h1 = sp["1h"];
    const h2 = sp["2h"];
    const showSecond = h2 && ((h2.spells || []).length || Number(h2.now) > Number(h2.from));
    return `<span class="mc-pressure mc-poss">
      <span class="mc-pressure-head">Possession · who has the ball · <i class="poss-key poss-home"></i> home <i class="poss-key poss-away"></i> away</span>
      ${possessionRibbonSvg(tl, h1, "1H")}
      <span class="mc-pressure-meta">${escapeHtml(possessionHalfMeta(tl, h1))}</span>
      ${showSecond ? possessionRibbonSvg(tl, h2, "2H") : ""}
      ${showSecond ? `<span class="mc-pressure-meta">${escapeHtml(possessionHalfMeta(tl, h2))}</span>` : ""}
      ${intensityHtml(tl)}
    </span>`;
  }

  function shareClockHtml(tl, key, title) {
    const c = tl[key];
    if (!c) return "";
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    const win = c.window || 15;
    const unit = key === "duels" ? "duels" : "events";
    const chart = shareSeriesSvg(tl, c, title);
    if (c.label === "quiet" || c.share?.home == null) {
      return `<span class="mc-pressure mc-share">
        <span class="mc-pressure-head">${escapeHtml(title)} · last ${win}' · home / 50% / away</span>
        <span class="mc-pressure-meta">Reading the last ${win}'…</span>
        ${chart}
      </span>`;
    }
    const h = Math.round(c.share.home * 100);
    const a = Math.max(0, 100 - h);
    const leadName = c.leader === "home" ? homeName : awayName;
    const leadCount = c.leader === "home" ? c.home : c.away;
    const leadPct = c.leader === "home" ? h : a;
    const meta = c.leader
      ? `${escapeHtml(leadName)} · ${leadCount} ${unit} · ${leadPct}%`
      : `Even — ${c.home} vs ${c.away} ${unit}`;
    return `<span class="mc-pressure mc-share${c.leader ? ` lead-${c.leader}` : ""}">
      <span class="mc-pressure-head">${escapeHtml(title)} · last ${win}' · home / 50% / away · graph is that window at every minute</span>
      <span class="mc-pressure-row">
        <b class="mc-pressure-h">${h}%</b>
        <span class="mc-pressure-bar" aria-hidden="true">
          <i class="mc-pressure-seg-h" style="width:${h}%"></i>
          <i class="mc-pressure-seg-a" style="width:${a}%"></i>
        </span>
        <b class="mc-pressure-a">${a}%</b>
      </span>
      ${chart}
      <span class="mc-pressure-meta">${meta}</span>
    </span>`;
  }

  function territoryLabel(tl) {
    const terr = tl.territory;
    if (!terr) return "";
    const fromPressure = pressureHeadline(tl);
    if (fromPressure) return fromPressure;
    const homeName = shortName(tl.home || "Home");
    const awayName = shortName(tl.away || "Away");
    switch (terr.label) {
      case "warming_up":
        return "Reading the game…";
      case "midfield":
        return "Midfield battle";
      case "home_attacking":
        return `${homeName} camped forward — ${awayName} pinned back`;
      case "away_attacking":
        return `${awayName} camped forward — ${homeName} pinned back`;
      default:
        return "Even territory";
    }
  }

  function territorySvg(tl) {
    const terr = tl.territory;
    if (!terr || !terr.total) {
      return `<span class="mc-timeline-loading">territory…</span>`;
    }
    const W = 320;
    const H = 148;
    const padX = 10;
    const padT = 8;
    const padB = 26;
    const pw = W - padX * 2;
    const ph = H - padT - padB;
    const cols = terr.cols || 6;
    const rows = terr.rows || 4;
    const cw = pw / cols;
    const ch = ph / rows;
    const maxCell = Math.max(1, Number(terr.max) || 1);
    const cells = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v = ((terr.cells || [])[r] || [])[c] || 0;
        if (!v) continue;
        const heat = Math.pow(v / maxCell, 0.7);
        cells.push(
          `<rect x="${(padX + c * cw).toFixed(1)}" y="${(padT + r * ch).toFixed(1)}" width="${cw.toFixed(1)}" height="${ch.toFixed(1)}" class="terr-cell" style="fill-opacity:${(heat * 0.6).toFixed(3)}"><title>${v} actions</title></rect>`
        );
      }
    }
    const thirds = terr.thirds || {};
    const pctText = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
    const midX = padX + pw / 2;
    const t1 = padX + pw / 6;
    const t3 = padX + (5 * pw) / 6;
    const boxH = ph * 0.55;
    const boxW = pw * 0.16;
    const goalY = padT + (ph - boxH) / 2;
    const win = terr.window || 15;
    const fromMin = terr.from_minute;
    const toMin = terr.to_minute;
    const windowWords =
      fromMin != null && toMin != null ? `last ${win}′ · ${fromMin}–${toMin}′` : `last ${win}′`;
    return `<svg class="mc-terr-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Territory map — where the ball has been in the last ${win} minutes">
      ${cells.join("")}
      <rect x="${padX}" y="${padT}" width="${pw}" height="${ph}" class="terr-line" fill="none"/>
      <line x1="${midX}" y1="${padT}" x2="${midX}" y2="${padT + ph}" class="terr-line"/>
      <circle cx="${midX}" cy="${padT + ph / 2}" r="${ph * 0.18}" class="terr-line" fill="none"/>
      <rect x="${padX}" y="${goalY}" width="${boxW}" height="${boxH}" class="terr-line" fill="none"/>
      <rect x="${padX + pw - boxW}" y="${goalY}" width="${boxW}" height="${boxH}" class="terr-line" fill="none"/>
      <line x1="${(padX + pw / 3).toFixed(1)}" y1="${padT}" x2="${(padX + pw / 3).toFixed(1)}" y2="${padT + ph}" class="terr-third"/>
      <line x1="${(padX + (2 * pw) / 3).toFixed(1)}" y1="${padT}" x2="${(padX + (2 * pw) / 3).toFixed(1)}" y2="${padT + ph}" class="terr-third"/>
      <text x="${t1}" y="${padT + 12}" class="terr-pct" text-anchor="middle">${pctText(thirds.home_def)}</text>
      <text x="${midX}" y="${padT + 12}" class="terr-pct" text-anchor="middle">${pctText(thirds.mid)}</text>
      <text x="${t3}" y="${padT + 12}" class="terr-pct" text-anchor="middle">${pctText(thirds.home_att)}</text>
      <text x="${padX}" y="${H - 14}" class="tl-label"><tspan class="tl-xg-h">◀ ${escapeHtml(shortName(tl.home || "Home"))}</tspan> defend</text>
      <text x="${W - padX}" y="${H - 14}" class="tl-label" text-anchor="end"><tspan class="tl-xg-a">${escapeHtml(shortName(tl.away || "Away"))} ▶</tspan> defend</text>
      <text x="${midX}" y="${H - 3}" class="terr-headline" text-anchor="middle">${escapeHtml(windowWords)} · ${escapeHtml(territoryLabel(tl))}</text>
    </svg>`;
  }

  async function loadMatchTimeline(m, mount, xgMount, opts = {}) {
    if (!mount) return;
    const quiet = Boolean(opts.quiet);
    const force = Boolean(opts.force);
    const preferCache = Boolean(opts.preferCache);
    const cached = state.timelines?.[m.event_id];
    const fresh = cached && Date.now() - cached._ts < TIMELINE_FRESH_MS;
    const hasSvg = () => !!mount.querySelector("svg.mc-tl-svg");

    const paint = (tl) => {
      const card = mount.closest(".match-chiclet");
      const root = card || document;
      const eid = CSS.escape(String(m.event_id));
      if (mount.isConnected) mount.innerHTML = timelineSvg(tl);
      if (xgMount && xgMount.isConnected) xgMount.innerHTML = xgSvg(tl);
      const e2e = root.querySelector(`.mc-e2e[data-e2e-for="${eid}"]`);
      if (e2e) e2e.innerHTML = endToEndHtml(tl, m);
      const stats = root.querySelector(`.mc-stats[data-stats-for="${eid}"]`);
      if (stats) stats.innerHTML = chicletStatsHtml(tl, m);
      const board = root.querySelector(`.mc-bulletin[data-bulletin-for="${eid}"]`);
      if (board) board.innerHTML = chicletBulletinHtml(tl, m);
      const terr = root.querySelector(`.mc-territory[data-terr-for="${eid}"]`);
      if (terr) terr.innerHTML = territorySvg(tl);
      const press = root.querySelector(`.mc-pressure-wrap[data-press-for="${eid}"]`);
      if (press) press.innerHTML = pressureHtml(tl);
      const poss = root.querySelector(`.mc-share-wrap[data-poss-for="${eid}"]`);
      if (poss) poss.innerHTML = possessionRibbonsHtml(tl);
      const duel = root.querySelector(`.mc-share-wrap[data-duel-for="${eid}"]`);
      if (duel) duel.innerHTML = shareClockHtml(tl, "duels", "Duels");
      if (card) {
        const shown = displayedScore(m, tl);
        applyChicletScore(card, shown.home, shown.away);
        applyChicletReds(card, tl);
        paintAddedTime(card, tl);
      }
    };

    const chartSig = (tl) =>
      JSON.stringify({
        minute: tl.minute,
        max: tl.max_minute,
        events: (tl.events || []).map((e) => [e.minute, e.kind, e.team, e.xg, e.player]),
        bulletin: (tl.bulletin || []).map((e) => [e.minute, e.kind, e.team, e.player, e.player_off]),
        xh: tl.xg?.home_total,
        xa: tl.xg?.away_total,
        e2e: [
          tl.end_to_end?.home_total,
          tl.end_to_end?.away_total,
          tl.end_to_end?.home?.at(-1)?.minute,
          tl.end_to_end?.away?.at(-1)?.minute,
          tl.end_to_end?.home?.at(-1)?.box,
          tl.end_to_end?.away?.at(-1)?.box,
        ],
        box: [
          tl.box_entries?.["1"]?.home?.length,
          tl.box_entries?.["1"]?.away?.length,
          tl.box_entries?.["2"]?.home?.length,
          tl.box_entries?.["2"]?.away?.length,
        ],
        fouls: [tl.counts?.home_foul, tl.counts?.away_foul],
        added: [
          tl.added_time?.["1h"]?.minutes,
          tl.added_time?.["1h"]?.seconds,
          tl.added_time?.["2h"]?.minutes,
          tl.added_time?.["2h"]?.seconds,
        ],
        halves: [
          tl.counts_by_half?.["1h"]?.home_shot,
          tl.counts_by_half?.["2h"]?.home_shot,
          tl.counts_by_half?.["1h"]?.home_xg,
          tl.counts_by_half?.["2h"]?.away_xg,
        ],
        terr: [tl.territory?.total, tl.territory?.from_minute, tl.territory?.to_minute, tl.territory?.window],
        press: [
          tl.pressure?.to_minute,
          tl.pressure?.home?.final_third,
          tl.pressure?.away?.final_third,
          tl.pressure?.series?.length,
          tl.pressure?.series?.at(-1)?.home,
        ],
        poss: [
          tl.possession?.to_minute,
          tl.possession?.home,
          tl.possession?.away,
          tl.possession?.series?.length,
          tl.possession?.series?.at(-1)?.home,
        ],
        spells: [
          tl.possession_spells?.["1h"]?.spells?.length,
          tl.possession_spells?.["1h"]?.now,
          tl.possession_spells?.["1h"]?.share?.home,
          tl.possession_spells?.["2h"]?.spells?.length,
          tl.possession_spells?.["2h"]?.now,
          tl.possession_spells?.["2h"]?.share?.home,
          tl.possession_spells?.["2h"]?.spells?.at(-1)?.to,
        ],
        intensity: [
          tl.intensity?.to_minute,
          tl.intensity?.score,
          tl.intensity?.swings_total,
          tl.intensity?.ball_km_total,
          tl.intensity?.league?.mean,
          tl.intensity?.series?.at(-1)?.score,
        ],
        duel: [
          tl.duels?.to_minute,
          tl.duels?.home,
          tl.duels?.away,
          tl.duels?.series?.length,
          tl.duels?.series?.at(-1)?.home,
        ],
      });

    // Keep existing pictograms visible while refetching — only fill empty mounts from cache.
    if (cached) {
      if (!hasSvg()) paint(cached);
      if (fresh && !force) return;
    } else if (!quiet && !hasSvg()) {
      mount.innerHTML = `<span class="mc-timeline-loading">timeline…</span>`;
      if (xgMount && !xgMount.querySelector("svg")) {
        xgMount.innerHTML = `<span class="mc-timeline-loading">xG…</span>`;
      }
    }

    if (preferCache && fresh && !force) return;

    try {
      const qs = liveQuery(m);
      const tl = await (await fetch(`/api/live/timeline?${qs}`)).json();
      tl._ts = Date.now();
      tl._syncedAt = Date.now();
      state.timelines = state.timelines || {};
      const prev = state.timelines[m.event_id];
      state.timelines[m.event_id] = tl;
      // Always push the play-derived score — a stale 0-0 board must not win.
      const card = mount.closest(".match-chiclet");
      if (card) {
        const shown = displayedScore(m, tl);
        applyChicletScore(card, shown.home, shown.away);
        // Period / first-half goals just arrived — the 2H-after-HT row can now resolve.
        paintPowerRow(card);
        paintAddedTime(card, tl);
      }
      // Skip SVG rewrite when nothing meaningful changed (the ticker keeps the cursor moving).
      if (hasSvg() && prev && chartSig(prev) === chartSig(tl)) return;
      paint(tl);
    } catch (err) {
      // Soft refresh: leave the last good chart up on network errors.
      if (quiet && (hasSvg() || cached)) return;
      if (mount.isConnected && !hasSvg()) {
        mount.innerHTML = `<span class="mc-timeline-loading">timeline unavailable</span>`;
      }
      if (xgMount && xgMount.isConnected && !xgMount.querySelector("svg")) {
        xgMount.innerHTML = `<span class="mc-timeline-loading">xG unavailable</span>`;
      }
    }
  }

  function moveNowCursor(svg, nowMinutes) {
    const padL = Number(svg.dataset.padL || 10);
    const padR = Number(svg.dataset.padR || 10);
    const W = Number(svg.dataset.width || 320);
    const maxM = Number(svg.dataset.max || 90);
    const x = (padL + (Math.min(maxM, nowMinutes) / maxM) * (W - padL - padR)).toFixed(1);
    const progress = svg.querySelector(".tl-progress");
    if (progress) progress.setAttribute("x2", x);
    const now = svg.querySelector(".tl-now");
    if (now) {
      now.setAttribute("x1", x);
      now.setAttribute("x2", x);
    }
  }

  function kickoffElapsedSeconds(m) {
    if (!m) return null;
    if (m.start) {
      const t = Date.parse(m.start);
      if (Number.isFinite(t)) {
        const elapsed = (Date.now() - t) / 1000;
        // First-half window only — after HT, start-based clocks run fast.
        if (elapsed >= 0 && elapsed <= 50 * 60) return elapsed;
      }
    }
    const cs = Number(m.clock_seconds);
    return Number.isFinite(cs) ? cs : null;
  }

  function tickLiveClocks() {
    const panel = $("#panel-live");
    if (!panel || panel.hidden || document.hidden) return;
    const grid = $("#matchChiclets");
    if (!grid) return;
    for (const btn of grid.querySelectorAll(".match-chiclet[data-event-id]")) {
      const eventId = btn.dataset.eventId;
      if (isFinishedMatch(btn.__match) || isUpcomingMatch(btn.__match)) continue;
      const tl = state.timelines?.[eventId];
      if (tl) {
        const secs = liveElapsedSeconds(tl);
        const nowM = Math.max(0.5, secs / 60);
        if (!tl.frozen) {
          const clockEl = btn.querySelector(".mc-clock-text");
          if (clockEl) clockEl.textContent = formatTickClock(secs);
        }
        paintAddedTime(btn, tl);
        const tlSvg = btn.querySelector(".mc-timeline svg");
        if (tlSvg) moveNowCursor(tlSvg, nowM);
        const xgSvgEl = btn.querySelector(".mc-xg svg");
        if (xgSvgEl) moveNowCursor(xgSvgEl, nowM);
        const e2eSvgEl = btn.querySelector(".mc-e2e svg");
        if (e2eSvgEl) moveNowCursor(e2eSvgEl, nowM);
        continue;
      }
      const secs = kickoffElapsedSeconds(btn.__match);
      if (secs == null) continue;
      const clockEl = btn.querySelector(".mc-clock-text");
      if (clockEl) clockEl.textContent = formatTickClock(secs);
    }
    tickLineupMinutes();
  }

  function tickLineupMinutes() {
    const mount = $("#pitchLineups");
    const m = state.selectedLive;
    if (!mount || !m || $("#pitchPanel")?.hidden) return;
    const now = lineupNowMinute(m);
    const title = mount.querySelector(".lu-title");
    if (title) {
      title.textContent = now > 0 ? `On the pitch · ${now}′` : m.start ? `XI · ${upcomingKick(m)}` : "XI";
    }
    if (now <= 0) return;
    const barW = 46;
    mount.querySelectorAll(".lu-player").forEach((g) => {
      const start = Number(g.dataset.in) || 0;
      const outRaw = g.dataset.out;
      const end = outRaw === "" || outRaw == null ? now : Number(outRaw);
      const mins = Math.max(0, end - start);
      const label = g.querySelector(".lu-mins");
      if (label) label.textContent = `${mins}′`;
      const frac = Math.max(0, Math.min(1, 1 - mins / 95));
      const stam = g.querySelector(".lu-stam");
      if (stam) {
        stam.setAttribute("width", (barW * frac).toFixed(1));
        stam.setAttribute("class", `lu-stam ${frac > 0.5 ? "ok" : frac > 0.25 ? "warn" : "low"}`);
      }
    });
  }

  function ensureLiveTicker() {
    if (state.liveTickTimer) return;
    state.liveTickTimer = setInterval(tickLiveClocks, 1000);
  }

  function renderLiveTabChiclets(opts = {}) {
    const scope = state.liveScope || "live";
    renderLeagueChiclets(
      "#leagueChiclets",
      "liveFilter",
      () => {
        renderLiveTabChiclets();
      },
      scope
    );
    renderMatchChiclets("#matchChiclets", state.liveFilter, state.selectedLive, selectLiveMatch, {
      withTimeline: true,
      soft: !!opts.soft,
      refreshTimelines: opts.refreshTimelines,
      scope,
    });
    document.querySelectorAll(".scope-btn").forEach((b) => {
      b.classList.toggle("on", b.dataset.scope === scope);
      b.setAttribute("aria-pressed", b.dataset.scope === scope ? "true" : "false");
    });
  }

  function setLiveScope(scope) {
    if (scope !== "live" && scope !== "finished" && scope !== "upcoming") return;
    if (scope === state.liveScope) return;
    persistLiveScope(scope);
    // Keep the selected leagues; drop any that have nothing in the new scope.
    state.liveFilter = pruneLeagueFilter(state.liveFilter, scope);
    renderLiveTabChiclets();
    refreshChicletLineups();
  }

  function renderSimilarTabChiclets(opts = {}) {
    renderLeagueChiclets("#similarLeagueChiclets", "similarFilter", () => {
      renderSimilarTabChiclets();
    });
    renderMatchChiclets(
      "#similarMatchChiclets",
      state.similarFilter,
      state.selectedSimilarLive,
      selectSimilarLive,
      { soft: !!opts.soft }
    );
  }

  function hidePitchPanel() {
    closePlayerCard();
    state.playerEvents = null;
    const panel = $("#pitchPanel");
    if (panel) panel.hidden = true;
    if (state.trackTimer) clearInterval(state.trackTimer);
    if (state.lineupTimer) clearInterval(state.lineupTimer);
    state.trackTimer = null;
    state.lineupTimer = null;
  }

  function closePitchPanel() {
    state.selectedLive = null;
    hidePitchPanel();
    renderLiveTabChiclets({ soft: true, refreshTimelines: false });
  }

  async function selectLiveMatch(m) {
    if (!state.selectedLive || String(state.selectedLive.event_id) !== String(m.event_id)) {
      closePlayerCard();
      state.playerEvents = null;
    }
    state.selectedLive = m;
    renderLiveTabChiclets({ soft: true, refreshTimelines: false });
    const panel = $("#pitchPanel");
    panel.hidden = false;
    $("#pitchTitle").textContent = `${m.home} ${m.home_score}–${m.away_score} ${m.away} · ${matchClockLabel(m)}`;
    panel.scrollIntoView({ behavior: "smooth", block: "start" });
    if (state.trackTimer) clearInterval(state.trackTimer);
    if (state.lineupTimer) clearInterval(state.lineupTimer);
    // Lineups exist ~1h before kickoff and after FT; refresh slowly while live.
    refreshLineups();
    state.lineupTimer = isFinishedMatch(m) ? null : setInterval(refreshLineups, 60000);
    if (isUpcomingMatch(m)) {
      state.trackTimer = null;
      const svg = $("#pitchSvg");
      if (svg) svg.replaceChildren();
      $("#pitchStats").innerHTML = "";
      $("#pitchFeed").innerHTML = `<p class="lede">Kickoff ${escapeHtml(upcomingWhen(m))} — pitch tracking starts when the match goes live.</p>`;
      return;
    }
    await refreshTrack();
    // Nothing moves after full time — no point polling the pitch feed.
    state.trackTimer = isFinishedMatch(m) ? null : setInterval(refreshTrack, 5000);
  }

  function liveQuery(m) {
    return new URLSearchParams({
      league: m.league_slug,
      event_id: m.event_id,
      home: m.home,
      away: m.away,
      hs: String(m.home_score),
      as: String(m.away_score),
      // ESPN leaves post-match clocks at "90'+6'"; tell the server it's full time.
      clock: isFinishedMatch(m) ? "FT" : m.clock || "",
      clock_s: m.clock_seconds != null ? String(m.clock_seconds) : "",
      chiclet: m.league_chiclet || "",
      league_name: m.league_name || "",
      start: m.start || "",
      home_id: m.home_id || "",
      away_id: m.away_id || "",
    });
  }

  async function selectSimilarLive(m) {
    state.selectedSimilarLive = m;
    state.selectedId = null;
    renderMatches();
    renderSimilarTabChiclets({ soft: true });
    await refreshSimilarLive();
    if (state.similarTimer) clearInterval(state.similarTimer);
    state.similarTimer = setInterval(refreshSimilarLive, 20000);
  }

  async function refreshSimilarLive() {
    const m = state.selectedSimilarLive;
    if (!m) return;
    try {
      const data = await (await fetch(`/api/live/similar?${liveQuery(m)}`)).json();
      renderLiveSimilar(data);
    } catch (err) {
      $("#freezeLabel").textContent = "Could not load live similar situation.";
      $("#goalContext").hidden = true;
      $("#scorelineEval").hidden = true;
      $("#concedeSummary").hidden = true;
    }
  }

  function pct(v) {
    if (v == null) return "—";
    return `${Math.round(Number(v) * 100)}%`;
  }

  function renderGoalContext(situation) {
    const box = $("#goalContext");
    const goals = situation.goals || [];
    if (!goals.length) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    const path = ["0-0"].concat(
      goals.map((g) => `${g.home_goals}-${g.away_goals}`)
    );
    box.innerHTML = `
      <div class="score-path">
        <span class="score-path-label">Live path</span>
        <span class="score-path-steps">${path.map((s, i) => {
          const tip = i === 0 ? "KO" : `${goals[i - 1].minute}' ${escapeHtml(goals[i - 1].team_name || "")}`;
          return `<span class="score-step${i === path.length - 1 ? " now" : ""}" title="${tip}">${escapeHtml(s)}</span>`;
        }).join('<span class="score-arrow">→</span>')}</span>
      </div>
    `;
  }

  function distChips(rows, limit = 6) {
    return (rows || [])
      .slice(0, limit)
      .map(
        (r) =>
          `<span class="team-stat${r.is_live_branch ? " focal live-branch" : ""}">${escapeHtml(r.score)} <b>${pct(r.pct)}</b> <span class="dim">n=${r.count}</span></span>`
      )
      .join("");
  }

  function renderHistoryBlock(title, evalData, tree, fromPrev) {
    if (!evalData) {
      return `<section class="sl-block"><div class="concede-title">${escapeHtml(title)}</div><p class="concede-lede">No mapped EPL history for this club.</p></section>`;
    }
    const n = evalData.count || 0;
    const atMin = evalData.at_minute != null ? Number(evalData.at_minute) : null;
    const atLabel = atMin != null ? ` @ ${atMin}′` : "";
    const forwardTree =
      tree && tree.count
        ? `<div class="concede-when sl-tree">
            <div class="concede-when-label">Branch tree from ${escapeHtml(tree.from)}${
              tree.at_minute != null ? ` @ ${Number(tree.at_minute)}′` : ""
            }</div>
            <div class="concede-stats">${distChips(tree.branches, 8)}</div>
          </div>`
        : "";
    const takenTree =
      fromPrev && fromPrev.count
        ? `<div class="concede-when sl-tree-taken">
            <div class="concede-when-label">Took branch ${escapeHtml(fromPrev.from)}${
              fromPrev.at_minute != null ? ` @ ${Number(fromPrev.at_minute)}′` : ""
            } → ${escapeHtml(fromPrev.live_to || "now")}</div>
            <div class="concede-stats">${distChips(fromPrev.branches, 8)}</div>
          </div>`
        : "";
    const peers = (evalData.peers || [])
      .slice(0, 6)
      .map((p) => {
        const after = (p.path_after || [])
          .map((x) => `${x.minute}'→${x.score}`)
          .join(" · ");
        return `<div class="peer-row peer-row-goals">
          <span class="min">${p.visit_minute}'</span>
          <span class="date">${escapeHtml(p.date)}</span>
          <span class="teams">${escapeHtml(p.home)} vs ${escapeHtml(p.away)} <span class="ft">${
            atMin != null ? `${escapeHtml(p.scoreline)} at ${atMin}′` : `hit ${escapeHtml(p.scoreline)}`
          } · FT ${escapeHtml(p.ft)}</span></span>
          <span class="meta"><span class="meta-line">${after ? escapeHtml(after) : "ended here"}</span></span>
        </div>`;
      })
      .join("");

    const sample =
      atMin != null
        ? `<b style="color:var(--text)">${n}</b> games were ${escapeHtml(evalData.scoreline)} at the ${atMin}′ mark.`
        : `<b style="color:var(--text)">${n}</b> games ever at this scoreline.`;

    return `<section class="sl-block">
      <div class="concede-title">${escapeHtml(title)} at ${escapeHtml(evalData.scoreline)}${atLabel}</div>
      <p class="concede-lede">
        ${sample}
        Ended ${escapeHtml(evalData.scoreline)}: <b style="color:var(--accent)">${pct(evalData.pct_ended_same)}</b>
        · more goals: <b style="color:var(--accent)">${pct(evalData.pct_more_goals)}</b>
        · next for/against: <b>${pct(evalData.pct_next_for)}</b> / <b>${pct(evalData.pct_next_against)}</b>
      </p>
      ${forwardTree}
      ${takenTree}
      <div class="concede-stats">
        <span class="score-dist-label">FT from here</span>
        ${distChips(evalData.ft_distribution)}
      </div>
      <div class="peer-list">${peers || `<p class="concede-lede">No peer rows.</p>`}</div>
    </section>`;
  }

  function renderScorelineEval(scorelines) {
    const el = $("#scorelineEval");
    if (!scorelines) {
      el.hidden = true;
      el.innerHTML = "";
      return;
    }
    el.hidden = false;
    const homeLabel = scorelines.home_fd
      ? `${scorelines.home} (${scorelines.home_fd})`
      : scorelines.home || "Home";
    const awayLabel = scorelines.away_fd
      ? `${scorelines.away} (${scorelines.away_fd})`
      : scorelines.away || "Away";
    const trees = scorelines.trees || {};
    const fromPrev = scorelines.trees_from_prev || {};
    const minuteBit =
      scorelines.minute != null
        ? ` — only games at this score at the <b style="color:var(--accent)">${Number(scorelines.minute)}′</b> mark count, so time left is priced in`
        : "";
    const branchNote = scorelines.prev_scoreline
      ? `<p class="concede-lede">Live path reached <b style="color:var(--accent);font-family:var(--mono)">${escapeHtml(scorelines.scoreline)}</b> from <b style="color:var(--accent);font-family:var(--mono)">${escapeHtml(scorelines.prev_scoreline)}</b>${minuteBit}. Branch trees below show what usually happens next — and which branch this match took.</p>`
      : `<p class="concede-lede">Current structure <b style="color:var(--accent);font-family:var(--mono)">${escapeHtml(scorelines.scoreline)}</b>${minuteBit} — club history first, then league. Branch trees show the next scoreline states.</p>`;

    el.innerHTML = `
      <div class="concede-title">Scoreline ${escapeHtml(scorelines.scoreline)}${scorelines.minute != null ? ` @ ${Number(scorelines.minute)}′` : ""}</div>
      ${branchNote}
      ${renderHistoryBlock(homeLabel + " history", scorelines.home_history, trees.home, fromPrev.home)}
      ${renderHistoryBlock(awayLabel + " history", scorelines.away_history, trees.away, fromPrev.away)}
      ${renderHistoryBlock("EPL league history", scorelines.league_history, trees.league, fromPrev.league)}
    `;
  }

  function renderLiveSimilar(data) {
    const sit = data.situation || {};
    const snap = sit.snapshot || data.query || {};
    $("#freezeTitle").textContent = `${sit.home || "?"} vs ${sit.away || "?"}`;
    $("#freezeLabel").textContent = `${sit.minute || snap.minute || "?"}′ · ${sit.home_score ?? snap.home_goals}-${sit.away_score ?? snap.away_goals}`;
    $("#freezeMeta").textContent =
      `Live ${sit.clock || ""} · ${snap.home_shots ?? 0}/${snap.home_sot ?? 0} vs ${snap.away_shots ?? 0}/${snap.away_sot ?? 0} shots/SOT`;
    renderGoalContext(sit);
    renderScorelineEval(data.scorelines);
    // Keep goal-minute peers available but collapsed away from primary UX
    const concede = $("#concedeSummary");
    concede.hidden = true;
    concede.innerHTML = "";
    renderSimilar(data.hits || []);
  }

  function pitchXY(x, y) {
    const px = 25 + (Number(x) / 100) * 1000;
    const py = 25 + (Number(y) / 100) * 630;
    return [px, py];
  }

  function drawPitchBase(svg) {
    svg.innerHTML = "";
    const ns = "http://www.w3.org/2000/svg";
    const add = (tag, attrs) => {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.appendChild(el);
      return el;
    };

    add("rect", { x: 0, y: 0, width: 1050, height: 680, class: "pitch-bg" });
    add("rect", { x: 25, y: 25, width: 1000, height: 630, class: "pitch-field" });
    add("line", { x1: 525, y1: 25, x2: 525, y2: 655, class: "pitch-line" });
    add("circle", { cx: 525, cy: 340, r: 91.5, class: "pitch-line" });
    add("circle", { cx: 525, cy: 340, r: 3, class: "pitch-spot" });
    add("rect", { x: 25, y: 165.5, width: 165, height: 349, class: "pitch-line" });
    add("rect", { x: 25, y: 256.5, width: 55, height: 167, class: "pitch-line" });
    add("rect", { x: 860, y: 165.5, width: 165, height: 349, class: "pitch-line" });
    add("rect", { x: 970, y: 256.5, width: 55, height: 167, class: "pitch-line" });
    add("rect", { x: 10, y: 290, width: 15, height: 100, class: "pitch-goal" });
    add("rect", { x: 1025, y: 290, width: 15, height: 100, class: "pitch-goal" });
    add("path", {
      d: "M190 278 A60 60 0 0 1 190 402",
      class: "pitch-line",
      fill: "none",
    });
    add("path", {
      d: "M860 278 A60 60 0 0 0 860 402",
      class: "pitch-line",
      fill: "none",
    });
  }

  function pitchFade(ev, windowMin) {
    const win = Number(ev.window || windowMin || 15);
    const age = ev.age != null ? Number(ev.age) : 0;
    if (!win) return 1;
    return Math.max(0.18, 1 - age / win);
  }

  function renderPitchHeat(svg, terr) {
    if (!terr || !terr.total || !terr.cells) return;
    const ns = "http://www.w3.org/2000/svg";
    const cols = terr.cols || 6;
    const rows = terr.rows || 4;
    const maxCell = Math.max(1, Number(terr.max) || 1);
    const x0 = 25;
    const y0 = 25;
    const cw = 1000 / cols;
    const ch = 630 / rows;
    const g = document.createElementNS(ns, "g");
    g.setAttribute("class", "pitch-heat");
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const v = (terr.cells[r] || [])[c] || 0;
        if (!v) continue;
        const el = document.createElementNS(ns, "rect");
        el.setAttribute("x", String(x0 + c * cw));
        el.setAttribute("y", String(y0 + r * ch));
        el.setAttribute("width", String(cw));
        el.setAttribute("height", String(ch));
        el.setAttribute("class", "pitch-heat-cell");
        el.setAttribute("fill-opacity", String((Math.pow(v / maxCell, 0.7) * 0.42).toFixed(3)));
        const tip = document.createElementNS(ns, "title");
        tip.textContent = `${v} touch${v === 1 ? "" : "es"} last ${terr.window || 15}′`;
        el.appendChild(tip);
        g.appendChild(el);
      }
    }
    svg.appendChild(g);
  }

  function renderPitch(track) {
    const svg = $("#pitchSvg");
    drawPitchBase(svg);
    renderPitchHeat(svg, track.territory);
    const ns = "http://www.w3.org/2000/svg";
    const add = (tag, attrs) => {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
      svg.appendChild(el);
      return el;
    };
    const win = track.window || 15;

    for (const p of track.passes || []) {
      if (p.x == null || p.y == null || p.x2 == null || p.y2 == null) continue;
      const [x1, y1] = pitchXY(p.x, p.y);
      const [x2, y2] = pitchXY(p.x2, p.y2);
      const fade = pitchFade(p, win);
      const away = p.side === "away";
      add("line", {
        x1,
        y1,
        x2,
        y2,
        class: away ? "pass-line pass-away" : "pass-line",
        opacity: fade.toFixed(3),
      });
      add("circle", {
        cx: x1,
        cy: y1,
        r: 3.5,
        class: away ? "pass-dot pass-away" : "pass-dot",
        opacity: fade.toFixed(3),
      });
    }

    for (const s of track.shots || []) {
      if (s.x == null || s.y == null) continue;
      const [x, y] = pitchXY(s.x, s.y);
      const kind =
        s.own_goal || s.type === "own-goal"
          ? "shot-og"
          : s.type === "goal" || s.type === "penalty-goal"
            ? "shot-goal"
            : s.type === "shot-on-target"
              ? "shot-on"
              : "shot-off";
      add("circle", {
        cx: x,
        cy: y,
        r: kind === "shot-goal" || kind === "shot-og" ? 8 : 6,
        class: kind,
        opacity: pitchFade(s, win).toFixed(3),
      });
    }

    if (track.ball && track.ball.x != null && track.ball.y != null) {
      const [bx, by] = pitchXY(track.ball.x, track.ball.y);
      add("circle", { cx: bx, cy: by, r: 14, class: "ball-halo" });
      add("circle", { cx: bx, cy: by, r: 7, class: "ball" });
      const label = add("text", { x: bx + 14, y: by - 12, class: "ball-label" });
      label.textContent = `${track.ball.clock || ""} ${track.ball.type || ""}`.trim();
    }

    const c = track.counts || {};
    const fromMin = track.from_minute;
    const toMin = track.to_minute;
    const windowBit =
      fromMin != null && toMin != null ? `${fromMin}–${toMin}′` : `last ${win}′`;
    $("#pitchStats").innerHTML = `
      <span class="stat-chiclet">Ball last ${win}′ <b>${escapeHtml(windowBit)}</b></span>
      <span class="stat-chiclet">Passes <b>${(track.passes || []).length}</b><span class="stat-dim"> / ${c.passes || 0}</span></span>
      <span class="stat-chiclet">Shots <b>${(track.shots || []).length}</b><span class="stat-dim"> / ${c.shots || 0}</span></span>
      <span class="stat-chiclet">On target <b>${c.shots_on || 0}</b></span>
      <span class="stat-chiclet">Goals <b>${c.goals || 0}</b></span>
    `;

    const feed = $("#pitchFeed");
    feed.innerHTML = "";
    for (const ev of (track.recent || []).slice(0, 18)) {
      const row = document.createElement("div");
      row.className = "feed-row";
      row.innerHTML = `<span class="feed-clock">${escapeHtml(ev.clock || "")}</span>
        <span class="feed-type">${escapeHtml(ev.type || "")}</span>
        <span class="feed-text">${escapeHtml(ev.text || "")}</span>`;
      feed.appendChild(row);
    }

    if (track.ball) {
      $("#pitchTitle").textContent =
        `${track.home} ${track.home_score}–${track.away_score} ${track.away} · ${matchClockLabel(state.selectedLive || track)}` +
        ` · ball @ ${Math.round(track.ball.x)},${Math.round(track.ball.y)} (${track.ball.type})`;
    }
  }

  async function refreshTrack() {
    const m = state.selectedLive;
    if (!m || isUpcomingMatch(m)) return;
    try {
      const track = await (await fetch(`/api/live/track?${liveQuery(m)}`)).json();
      renderPitch(track);
    } catch (err) {
      $("#pitchFeed").innerHTML = `<p class="lede">Could not load pitch tracking.</p>`;
    }
  }

  // —— Formation lineups on the pitch panel ——

  function lineupNowMinute(m) {
    if (!m || isUpcomingMatch(m) || m.state === "pre") return 0;
    const tl = state.timelines?.[m.event_id];
    if (tl) return Math.max(1, Math.round(liveNowMinutes(tl)));
    if (isFinishedMatch(m)) return 90;
    const clock = String(m.clock || "");
    // Upcoming kickoff labels look like "15:00" — don't treat that as the 15th minute.
    if (/^\d{1,2}:\d{2}/.test(clock)) return 0;
    const mm = clock.match(/(\d+)/);
    return mm ? Math.max(1, Math.min(120, Number(mm[1]))) : 1;
  }

  function lineupMinutes(p, now) {
    const start = Number(p.in_minute) || 0;
    const end = p.out_minute != null ? Number(p.out_minute) : now;
    return Math.max(0, end - start);
  }

  // Rows from the formation string: place 1 = GK, then each digit takes the
  // next places (4-2-3-1 → [1] [2-5] [6-7] [8-10] [11]).
  function formationRows(players, formation) {
    const digits = (String(formation || "").match(/\d+/g) || []).map(Number);
    const onPitch = players.filter((p) => p.on_pitch);
    const placed = onPitch.filter((p) => Number(p.place) > 0).sort((a, b) => a.place - b.place);
    const loose = onPitch.filter((p) => !(Number(p.place) > 0));
    const rows = [];
    let cursor = 0;
    const sizes = [1, ...digits];
    for (const size of sizes) {
      const row = placed.slice(cursor, cursor + size);
      cursor += size;
      if (row.length) rows.push(row);
    }
    if (cursor < placed.length) rows.push(placed.slice(cursor));
    while (loose.length) rows.push(loose.splice(0, 4));
    return rows;
  }

  function powerClass(power) {
    if (power >= 75) return "hot";
    if (power < 60) return "cold";
    return "";
  }

  function lineupPlayerSvg(p, x, y, side, now) {
    const mins = lineupMinutes(p, now);
    const frac = Math.max(0, Math.min(1, 1 - mins / 95));
    const stamCls = frac > 0.5 ? "ok" : frac > 0.25 ? "warn" : "low";
    const name = shortName(p.short || p.name || "?");
    const cameOn = Number(p.in_minute) > 0;
    const s = p.stats || {};
    const statBits = [
      s.goals ? `${s.goals}⚽` : "",
      s.assists ? `${s.assists}A` : "",
      s.shots ? `${s.shots} shot${s.shots === 1 ? "" : "s"}` : "",
      s.sot ? `${s.sot} on target` : "",
      s.saves ? `${s.saves} saves` : "",
      s.yellow ? "🟨" : "",
      s.red ? "🟥" : "",
    ].filter(Boolean);
    const faceBits = [s.goals ? `${s.goals}⚽` : "", s.shots ? `${s.shots}sh` : ""].filter(Boolean);
    const face = faceBits.join(" ");
    const faceW = face ? Math.max(30, face.length * 6.6 + 10) : 0;
    const title = `${p.name || name}${p.pos ? ` · ${p.pos}` : ""} · power ${p.power} · ${mins}′ on the pitch${
      cameOn ? ` · SUB ON ${p.in_minute}′ for ${p.sub_for || "?"}` : ""
    }${statBits.length ? ` · ${statBits.join(" · ")}` : ""}`;
    const barW = 46;
    const stamY = cameOn ? 50 : 36;
    const subMark = cameOn
      ? `<circle class="lu-sub-ring" r="21"/>
      <rect class="lu-sub-badge" x="-22" y="34" width="44" height="13" rx="3"/>
      <text class="lu-sub-tag" y="44.2" text-anchor="middle">IN ${p.in_minute}′</text>`
      : "";
    const minsLabel = now > 0 ? `${mins}′` : "";
    return `<g class="lu-player lu-${side}${cameOn ? " lu-sub" : ""}" data-side="${side}" data-player="${escapeHtml(p.short || p.name || "")}" data-player-full="${escapeHtml(p.name || "")}" data-keeper="${p.keeper ? "1" : ""}" data-in="${Number(p.in_minute) || 0}" data-out="${p.out_minute == null ? "" : Number(p.out_minute)}" data-sub-for="${escapeHtml(p.sub_for || "")}" role="button" tabindex="0" transform="translate(${x.toFixed(1)},${y.toFixed(1)})">
      <title>${escapeHtml(title)} · click for the player card</title>
      <circle class="lu-dot" r="16"/>
      ${subMark}
      <text class="lu-jersey" y="4.5" text-anchor="middle">${escapeHtml(p.jersey || "")}</text>
      <rect class="lu-power ${powerClass(p.power)}" x="10" y="-27" width="26" height="15" rx="3"/>
      <text class="lu-power-num" x="23" y="-15.5" text-anchor="middle">${p.power}</text>
      ${face ? `<rect class="lu-face" x="${(-faceW / 2).toFixed(1)}" y="-44" width="${faceW.toFixed(1)}" height="14" rx="3"/><text class="lu-goal" x="0" y="-34" text-anchor="middle">${face}</text>` : ""}
      <text class="lu-name" y="31" text-anchor="middle">${escapeHtml(name)}</text>
      <rect class="lu-stam-bg" x="${-barW / 2}" y="${stamY}" width="${barW}" height="4" rx="2"/>
      <rect class="lu-stam ${stamCls}" x="${-barW / 2}" y="${stamY}" width="${(barW * frac).toFixed(1)}" height="4" rx="2"/>
      <text class="lu-mins" y="${stamY + 12}" text-anchor="middle">${minsLabel}</text>
      ${s.yellow || s.red ? `<rect class="lu-card ${s.red ? "red" : "yellow"}" x="-30" y="-4" width="7" height="10" rx="1"/>` : ""}
    </g>`;
  }

  function lineupSideSvg(sideData, side, now) {
    const rows = formationRows(sideData.players || [], sideData.formation);
    if (!rows.length) return "";
    const xStart = 88;
    const xEnd = 462;
    const parts = [];
    rows.forEach((row, i) => {
      const t = rows.length === 1 ? 0 : i / (rows.length - 1);
      const xHome = xStart + t * (xEnd - xStart);
      const x = side === "home" ? xHome : 1050 - xHome;
      row.forEach((p, j) => {
        const y = 25 + ((j + 1) * 630) / (row.length + 1);
        parts.push(lineupPlayerSvg(p, x, y, side, now));
      });
    });
    return parts.join("");
  }

  function renderLineups(data, m) {
    const mount = $("#pitchLineups");
    if (!mount) return;
    if (!data || !data.available) {
      mount.innerHTML = `<p class="lede lu-note">Lineups land on ESPN about an hour before kickoff.</p>`;
      return;
    }
    const now = lineupNowMinute(m);
    const subCount = (sd) => (sd.players || []).filter((p) => p.in_minute).length;
    const clock =
      now > 0
        ? `On the pitch · ${now}′`
        : m.start
          ? `XI · ${upcomingKick(m)}`
          : "XI";
    mount.innerHTML = `
      <div class="lu-head">
        <span class="lu-team lu-team-home">${escapeHtml(shortName(data.home.team || m.home))} <b>${escapeHtml(data.home.formation || "—")}</b>${subCount(data.home) ? ` · ${subCount(data.home)} sub${subCount(data.home) === 1 ? "" : "s"}` : ""}</span>
        <span class="lu-title">${escapeHtml(clock)}</span>
        <span class="lu-team lu-team-away"><b>${escapeHtml(data.away.formation || "—")}</b> ${escapeHtml(shortName(data.away.team || m.away))}${subCount(data.away) ? ` · ${subCount(data.away)} sub${subCount(data.away) === 1 ? "" : "s"}` : ""}</span>
      </div>
      <svg class="lu-svg" viewBox="0 0 1050 680" role="img" aria-label="Formations and players on the pitch">
        <rect x="0" y="0" width="1050" height="680" class="pitch-bg"/>
        <rect x="25" y="25" width="1000" height="630" class="pitch-field"/>
        <line x1="525" y1="25" x2="525" y2="655" class="pitch-line"/>
        <circle cx="525" cy="340" r="91.5" class="pitch-line"/>
        <rect x="25" y="165.5" width="165" height="349" class="pitch-line"/>
        <rect x="860" y="165.5" width="165" height="349" class="pitch-line"/>
        ${lineupSideSvg(data.home, "home", now)}
        ${lineupSideSvg(data.away, "away", now)}
      </svg>
      <p class="lede lu-note">Hover a player for the full line, <b>click him for his player card</b> — every logged touch, pass and shot, a touch map, and a highlight cut list you can run against your own recording. <b>Power</b> is a match-performance number from ESPN's live stats (goals, assists, shots, saves, fouls, cards) — 65 is a quiet, tidy game. Beside it, <b>2⚽ 5sh</b> is his goals and shots in this match. The bar is <b>freshness by minutes played</b> (ESPN has no distance-run data); subs come on full. <b class="lu-sub-legend">IN 74′</b> is a player who was subbed on at that minute — dashed ring; click him and the card names who came off.</p>`;
    bindLineupPlayerClicks(mount, m);
  }

  function bindLineupPlayerClicks(mount, m) {
    const svg = mount.querySelector(".lu-svg");
    if (!svg) return;
    const open = (g) => {
      openPlayerCard(m, {
        side: g.dataset.side,
        name: g.dataset.player || "",
        full: g.dataset.playerFull || "",
        keeper: g.dataset.keeper === "1",
        inMinute: Number(g.dataset.in) || 0,
        subFor: g.dataset.subFor || "",
      });
    };
    svg.addEventListener("click", (ev) => {
      const g = ev.target.closest(".lu-player");
      if (g) open(g);
    });
    svg.addEventListener("keydown", (ev) => {
      if (ev.key !== "Enter" && ev.key !== " ") return;
      const g = ev.target.closest(".lu-player");
      if (g) {
        ev.preventDefault();
        open(g);
      }
    });
  }

  async function refreshLineups() {
    const m = state.selectedLive;
    if (!m) return;
    try {
      const qs = new URLSearchParams({ league: m.league_slug, event_id: m.event_id });
      const data = await (await fetch(`/api/live/lineups?${qs}`)).json();
      renderLineups(data, m);
      // The chiclet's starters row shares this squad.
      data._ts = Date.now();
      state.lineups = state.lineups || {};
      state.lineups[m.event_id] = data;
      document.querySelectorAll(".match-chiclet").forEach((card) => {
        if (card.__match?.event_id === m.event_id) paintPowerRow(card);
      });
    } catch (err) {
      const mount = $("#pitchLineups");
      if (mount && !mount.querySelector("svg")) mount.innerHTML = "";
    }
    if (state.playerCard) refreshPlayerEvents(m, { quiet: true });
  }

  // —— Player card: live event stream + highlight cut list ——

  const PLAYER_EVENTS_FRESH_MS = 25000;

  const PLAYER_TAG_WORDS = {
    goal: "GOAL",
    own_goal: "own goal",
    shot_on: "shot on target",
    blocked: "shot blocked",
    shot: "shot",
    pass: "pass",
    corner: "corner",
    free_kick: "free kick",
    duel: "duel",
    save: "save",
    touch: "touch",
    foul: "foul",
    yellow: "yellow card",
    red: "red card",
  };

  async function refreshPlayerEvents(m, opts = {}) {
    const cached = state.playerEvents;
    const fresh =
      cached &&
      String(cached.event_id) === String(m.event_id) &&
      Date.now() - cached._ts < PLAYER_EVENTS_FRESH_MS;
    if (fresh && !opts.force) {
      renderPlayerCard();
      return;
    }
    try {
      const data = await (await fetch(`/api/live/player-events?${liveQuery(m)}`)).json();
      state.playerEvents = { ...data, _ts: Date.now() };
      renderPlayerCard();
    } catch (err) {
      if (!opts.quiet) {
        const mount = $("#playerCard");
        if (mount && !mount.querySelector(".pc-head")) {
          mount.innerHTML = `<p class="lede">Player events feed error — try again in a moment.</p>`;
        }
      }
    }
  }

  function playerNameKey(name) {
    return String(name || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-z ]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function findPlayerEntry(data, sel) {
    const rows = data?.players?.[sel.side] || [];
    const want = playerNameKey(sel.name);
    const wantFull = playerNameKey(sel.full);
    let hit = rows.find((p) => playerNameKey(p.name) === want || playerNameKey(p.name) === wantFull);
    if (hit) return hit;
    // Plays file "H. Son", lineups "Son Heung-Min" — fall back to a unique surname.
    const surname = (wantFull || want).split(" ").pop();
    if (!surname) return null;
    const bySurname = rows.filter((p) => playerNameKey(p.name).split(" ").includes(surname));
    return bySurname.length === 1 ? bySurname[0] : null;
  }

  function findLineupPlayer(m, sel) {
    const rows = lineupFor(m)?.[sel.side]?.players || [];
    const keys = [sel.full, sel.name].map(playerNameKey).filter(Boolean);
    if (!keys.length) return null;
    return (
      rows.find((p) => keys.includes(playerNameKey(p.name)) || keys.includes(playerNameKey(p.short))) || null
    );
  }

  function playerCardSubHtml(m, sel) {
    const lu = findLineupPlayer(m, sel);
    const inMinute = Number(sel.inMinute || lu?.in_minute || 0);
    if (!(inMinute > 0)) return "";
    let off = sel.subFor || lu?.sub_for || "";
    if (!off) {
      const me = playerNameKey(lu?.short || lu?.name || sel.name);
      const teammates = lineupFor(m)?.[sel.side]?.players || [];
      const hit = teammates.find((p) => playerNameKey(p.sub_by) === me);
      off = hit ? hit.short || hit.name : "";
    }
    return `<span class="pc-sub">IN ${inMinute}′ for ${escapeHtml(off || "?")}</span>`;
  }

  function openPlayerCard(m, sel) {
    state.playerCard = sel;
    const mount = $("#playerCard");
    if (mount) {
      mount.hidden = false;
      if (!mount.querySelector(".pc-head")) {
        mount.innerHTML = `
        <div class="pc-head">
          <span><b>${escapeHtml(sel.full || sel.name)}</b>${playerCardSubHtml(m, sel)}</span>
        </div>
        <p class="lede">Reading ${escapeHtml(sel.name || "player")}’s plays…</p>`;
      }
    }
    refreshPlayerEvents(m, { force: false });
    mount?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function closePlayerCard() {
    state.playerCard = null;
    const mount = $("#playerCard");
    if (mount) {
      mount.hidden = true;
      mount.innerHTML = "";
    }
  }

  function bindPlayerCardClose(mount) {
    mount?.querySelectorAll("[data-pc-close]").forEach((btn) => {
      btn.addEventListener("click", closePlayerCard);
    });
  }

  function playerClipWindows(events, clip) {
    const before = Number(clip?.before_s) || 6;
    const after = Number(clip?.after_s) || 7;
    const rows = events
      .filter((e) => e.tag !== "foul")
      .map((e) => {
        const s = e.seconds != null ? Number(e.seconds) : (Number(e.minute) - 1) * 60 + 30;
        return { half: e.half, from: Math.max(0, s - before), to: s + after, tags: [e.tag], clock: e.clock };
      })
      .sort((a, b) => (a.half === b.half ? a.from - b.from : a.half < b.half ? -1 : 1));
    const merged = [];
    for (const w of rows) {
      const last = merged[merged.length - 1];
      if (last && last.half === w.half && w.from <= last.to + 2) {
        last.to = Math.max(last.to, w.to);
        last.tags.push(...w.tags);
      } else {
        merged.push({ ...w });
      }
    }
    return merged;
  }

  function mmss(totalS) {
    const s = Math.max(0, Math.round(totalS));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
  }

  function clipLabel(tags) {
    const uniq = [...new Set(tags)];
    return uniq.map((t) => PLAYER_TAG_WORDS[t] || t).join(" + ");
  }

  function playerCutListText(m, player, windows) {
    const lines = [
      `Highlight cut list — ${player.name} (${player.team})`,
      `${m.home} vs ${m.away} · ${new Date().toISOString().slice(0, 10)}`,
      "",
      "Times are MATCH CLOCK. To find them in your own recording, note the",
      "recording time when the ref started each half, then add the offset:",
      "  clip time in recording = half kickoff time in recording + 'into half'",
      "",
      `${"#".padEnd(4)}${"half".padEnd(6)}${"clock".padEnd(14)}${"into half".padEnd(16)}what`,
    ];
    windows.forEach((w, i) => {
      const base = w.half === "2h" ? 45 * 60 : 0;
      const intoHalf = `${mmss(Math.max(0, w.from - base))}–${mmss(Math.max(0, w.to - base))}`;
      const clock = `${mmss(w.from)}–${mmss(w.to)}`;
      lines.push(
        `${String(i + 1).padEnd(4)}${w.half.toUpperCase().padEnd(6)}${clock.padEnd(14)}${intoHalf.padEnd(16)}${clipLabel(w.tags)}`
      );
    });
    lines.push("", `${windows.length} clips · source: ESPN play-by-play (logged plays, not broadcast touch data)`);
    return lines.join("\n");
  }

  function playerFfmpegScript(m, player, windows) {
    const safe = playerNameKey(player.name).replace(/ /g, "_") || "player";
    const cuts = windows
      .map((w, i) => {
        const base = w.half === "2h" ? 45 * 60 : 0;
        const start = Math.max(0, Math.round(w.from - base));
        const dur = Math.max(4, Math.round(w.to - w.from));
        const label = clipLabel(w.tags).replace(/[^a-z0-9 +]/gi, "").replace(/[ +]+/g, "-");
        return `clip ${w.half} ${start} ${dur} "${String(i + 1).padStart(2, "0")}-${w.clock.replace(/[^0-9+]/g, "")}-${label}"`;
      })
      .join("\n");
    return `#!/usr/bin/env bash
# Highlights: ${player.name} — ${m.home} vs ${m.away}
# Built from the ESPN play-by-play by eeesoc. Personal use of your own recording.
#
# Usage: ./${safe}_highlights.sh RECORDING.mp4 KICKOFF_1H [KICKOFF_2H]
#   KICKOFF_1H  time in YOUR RECORDING when the 1st half kicked off (h:mm:ss or mm:ss)
#   KICKOFF_2H  time in your recording when the 2nd half kicked off — 2H clips are
#               skipped if omitted
set -euo pipefail
SRC="\${1:?usage: $0 RECORDING.mp4 KICKOFF_1H [KICKOFF_2H]}"
K1="\${2:?need the recording time of 1st-half kickoff}"
K2="\${3:-}"
secs() { local IFS=:; set -- $1; if [ $# -eq 3 ]; then echo $((10#$1*3600+10#$2*60+10#$3)); else echo $((10#$1*60+10#$2)); fi; }
K1S=$(secs "$K1"); K2S=""
if [ -n "$K2" ]; then K2S=$(secs "$K2"); fi
OUT="${safe}_highlights"; mkdir -p "$OUT"; : > "$OUT/concat.txt"; N=0
clip() { # half start_into_half_s duration_s name
  local base=$K1S
  if [ "$1" = "2h" ]; then
    if [ -z "$K2S" ]; then echo "skip (no 2H kickoff given): $4"; return 0; fi
    base=$K2S
  fi
  N=$((N+1))
  local f="$OUT/$4.mp4"
  # Re-encode so cuts are frame-accurate (stream copy snaps to keyframes) and
  # every clip matches for the lossless concat below.
  ffmpeg -hide_banner -loglevel error -ss $((base + $2)) -i "$SRC" -t "$3" \\
    -c:v libx264 -preset veryfast -crf 20 -c:a aac -b:a 128k "$f" </dev/null
  echo "file '$4.mp4'" >> "$OUT/concat.txt"
  echo "cut $f"
}
${cuts}
ffmpeg -hide_banner -loglevel error -f concat -safe 0 -i "$OUT/concat.txt" -c copy "$OUT/${safe}_reel.mp4"
echo "done → $OUT/${safe}_reel.mp4 ($N clips)"
`;
  }

  function downloadText(filename, text) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  }

  function playerTouchMapSvg(player) {
    const W = 320;
    const H = 200;
    const padX = 8;
    const padT = 8;
    const padB = 22;
    const pw = W - padX * 2;
    const ph = H - padT - padB;
    const dots = (player.events || [])
      .filter((e) => e.x != null && e.y != null && e.tag !== "foul")
      .map((e) => {
        const cx = padX + (Math.max(0, Math.min(100, Number(e.x))) / 100) * pw;
        const cy = padT + (Math.max(0, Math.min(100, Number(e.y))) / 100) * ph;
        const cls = e.tag === "goal" ? "goal" : e.tag === "shot_on" ? "sot" : PLAYER_SHOT_SET.has(e.tag) ? "shot" : e.tag === "pass" ? "pass" : "touch";
        return `<circle class="pc-dot pc-${cls}" cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${cls === "goal" ? 5 : 3.2}"><title>${escapeHtml(e.clock)} · ${escapeHtml(PLAYER_TAG_WORDS[e.tag] || e.tag)}</title></circle>`;
      })
      .join("");
    return `<svg class="pc-map" viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="${escapeHtml(player.name)} touch map, attacking right">
      <rect x="${padX}" y="${padT}" width="${pw}" height="${ph}" class="terr-line" fill="rgba(255,255,255,0.02)"/>
      <line x1="${W / 2}" y1="${padT}" x2="${W / 2}" y2="${padT + ph}" class="terr-line"/>
      <circle cx="${W / 2}" cy="${padT + ph / 2}" r="${ph * 0.17}" class="terr-line" fill="none"/>
      <rect x="${padX}" y="${padT + ph * 0.24}" width="${pw * 0.14}" height="${ph * 0.52}" class="terr-line" fill="none"/>
      <rect x="${padX + pw * 0.86}" y="${padT + ph * 0.24}" width="${pw * 0.14}" height="${ph * 0.52}" class="terr-line" fill="none"/>
      ${dots}
      <text x="${W - padX}" y="${H - 8}" class="tl-label" text-anchor="end">attacks ▶</text>
    </svg>`;
  }

  const PLAYER_SHOT_SET = new Set(["goal", "shot_on", "blocked", "shot", "own_goal"]);

  function playerCardCountsHtml(c) {
    const bits = [
      ["touches", c.touches],
      ["passes", c.passes],
      ["shots", c.shots],
      ["on target", c.sot],
      ["goals", c.goals],
      ["duels", c.duels],
      ["set pieces", c.set_pieces],
      ["saves", c.saves],
      ["fouls", c.fouls],
      ["cards", c.cards],
    ].filter(([, v]) => v > 0);
    if (!bits.length) return `<span class="pc-chip">no logged plays yet</span>`;
    return bits.map(([k, v]) => `<span class="pc-chip"><b>${v}</b> ${escapeHtml(k)}</span>`).join("");
  }

  function renderPlayerCard() {
    const mount = $("#playerCard");
    const sel = state.playerCard;
    const m = state.selectedLive;
    if (!mount || !sel || !m) return;
    const data = state.playerEvents;
    if (!data || String(data.event_id) !== String(m.event_id)) return;
    const player = findPlayerEntry(data, sel);
    const subLine = playerCardSubHtml(m, sel);
    mount.hidden = false;
    if (!player) {
      mount.innerHTML = `
        <div class="pc-head">
          <span><b>${escapeHtml(sel.full || sel.name)}</b>${subLine}</span>
          <button type="button" class="chiclet-tool" data-pc-close>✕ close</button>
        </div>
        <p class="lede">No logged plays for ${escapeHtml(sel.name)} yet — ESPN files player names on passes, shots and duels as the feed catches up. Check back in a minute.</p>
        <div class="pc-foot"><button type="button" class="chiclet-tool" data-pc-close>✕ close</button></div>`;
      bindPlayerCardClose(mount);
      return;
    }
    const events = [...player.events].reverse();
    const rows = events
      .slice(0, 80)
      .map((e) => {
        const word = PLAYER_TAG_WORDS[e.tag] || e.tag;
        const cls = e.tag === "goal" ? " pc-ev-goal" : PLAYER_SHOT_SET.has(e.tag) ? " pc-ev-shot" : e.tag === "yellow" || e.tag === "red" ? " pc-ev-card" : "";
        return `<li class="pc-ev${cls}"><span class="pc-ev-min">${escapeHtml(e.clock)}</span><span class="pc-ev-word">${escapeHtml(word)}</span></li>`;
      })
      .join("");
    const windows = playerClipWindows(player.events, data.clip);
    const keeperNote = sel.keeper
      ? `<p class="pc-note">Keeper — the reel would mostly be saves and goal kicks, so you probably want an outfield player, but the export works all the same.</p>`
      : "";
    mount.innerHTML = `
      <div class="pc-head">
        <span><b>${escapeHtml(player.name)}</b> · ${escapeHtml(shortName(player.team || ""))}${sel.keeper ? " · GK" : ""}${subLine}</span>
        <span class="pc-tools">
          <button type="button" class="chiclet-tool" id="pcCutList" title="Download the clip list (match-clock times) as text">⬇ cut list</button>
          <button type="button" class="chiclet-tool" id="pcScript" title="Download a bash script that cuts these clips out of your own recording with ffmpeg">⬇ ffmpeg script</button>
          <button type="button" class="chiclet-tool" data-pc-close>✕ close</button>
        </span>
      </div>
      <div class="pc-chips">${playerCardCountsHtml(player.counts)}</div>
      <div class="pc-body">
        ${playerTouchMapSvg(player)}
        <ol class="pc-events" aria-label="Newest plays first">${rows || `<li class="pc-ev"><span class="pc-ev-word">nothing logged yet</span></li>`}</ol>
      </div>
      <p class="pc-note">${windows.length} highlight clip${windows.length === 1 ? "" : "s"} (each ±${data.clip?.before_s ?? 6}–${data.clip?.after_s ?? 7}s around a logged play, overlaps merged). The cut list gives match-clock times; the script cuts your own screen recording once you tell it when each half kicked off in that file. Plays and names come from ESPN's play-by-play — logged plays, not broadcast-grade touch data.</p>
      ${keeperNote}
      <div class="pc-foot"><button type="button" class="chiclet-tool" data-pc-close>✕ close</button></div>`;
    bindPlayerCardClose(mount);
    $("#pcCutList")?.addEventListener("click", () => {
      downloadText(`${playerNameKey(player.name).replace(/ /g, "_")}_cutlist.txt`, playerCutListText(m, player, windows));
    });
    $("#pcScript")?.addEventListener("click", () => {
      downloadText(`${playerNameKey(player.name).replace(/ /g, "_")}_highlights.sh`, playerFfmpegScript(m, player, windows));
    });
  }

  // —— WinProb tab ——

  function wpPct(v) {
    if (v == null) return "—";
    return `${Math.round(Number(v) * 100)}%`;
  }

  async function refreshWinprob() {
    const stamp = $("#winprobStamp");
    try {
      const data = await (await fetch("/api/winprob")).json();
      state.winprob = data;
      stamp.textContent = `${(data.fixtures || []).length} scheduled · updated ${new Date().toLocaleTimeString()}`;
      renderWinprob();
    } catch (err) {
      stamp.textContent = "winprob feed error";
    }
  }

  const WP_BUCKETS = ["<50", "50-55", ">55-60", ">60"];

  function wpRecordLine(rec) {
    if (!rec || !rec.total) return "—";
    return `${rec.correct}–${rec.wrong} (${wpPct(rec.pct)})`;
  }

  function wpBucketClass(key) {
    if (key === ">60") return "wp-b-hi";
    if (key === ">55-60") return "wp-b-mid";
    if (key === "50-55") return "wp-b-ok";
    return "wp-b-lo";
  }

  function wpBucketChip(key, rec, league, windowName) {
    const empty = !rec || !rec.total;
    const label = empty ? `${key} —` : `${key} ${rec.correct}–${rec.wrong} (${wpPct(rec.pct)})`;
    const focus = state.wpFocus;
    const on =
      focus &&
      focus.kind === "bucket" &&
      focus.bucket === key &&
      String(focus.league || "") === String(league || "") &&
      (focus.window || "last30") === (windowName || "last30");
    return `<button type="button" class="wp-bucket ${wpBucketClass(key)}${on ? " on" : ""}${
      empty ? " dim" : ""
    }" data-bucket="${escapeHtml(key)}" data-league="${escapeHtml(league || "")}" data-window="${escapeHtml(
      windowName || "last30"
    )}" ${empty ? "disabled" : ""}>${escapeHtml(label)}</button>`;
  }

  function wpBucketRow(buckets, league, windowName) {
    const map = buckets || {};
    return `<div class="wp-bucket-row" role="toolbar" aria-label="Pick confidence buckets">${WP_BUCKETS.map(
      (key) => wpBucketChip(key, map[key], league, windowName)
    ).join("")}</div>`;
  }

  function wpDailyChartSvg(days, focusDate) {
    const rows = days || [];
    if (!rows.length) {
      return `<p class="lede empty-live">No graded matchdays in this window yet.</p>`;
    }
    const W = 720;
    const H = 168;
    const padL = 36;
    const padR = 10;
    const padT = 22;
    const padB = 36;
    const innerW = W - padL - padR;
    const innerH = H - padT - padB;
    const n = rows.length;
    const gap = n > 20 ? 2 : 4;
    const barW = Math.max(4, (innerW - gap * (n - 1)) / n);
    const yAt = (pct) => padT + innerH * (1 - pct);
    const ticks = [0, 0.25, 0.5, 0.75, 1];
    const grid = ticks
      .map((t) => {
        const y = yAt(t).toFixed(1);
        const cls = t === 0.5 ? "wp-chart-mid" : "wp-chart-grid";
        return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="${cls}"/>
          <text x="${padL - 6}" y="${(Number(y) + 3).toFixed(1)}" class="wp-chart-tick" text-anchor="end">${Math.round(
            t * 100
          )}%</text>`;
      })
      .join("");
    const bars = rows
      .map((d, i) => {
        const pct = d.total ? Number(d.pct) || 0 : 0;
        const x = padL + i * (barW + gap);
        const h = innerH * pct;
        const y = yAt(pct);
        const on = focusDate && focusDate === d.date;
        const tipBuckets = WP_BUCKETS.map((key) => {
          const b = (d.buckets || {})[key];
          if (!b || !b.total) return `${key}: —`;
          return `${key}: ${b.correct}–${b.wrong} (${wpPct(b.pct)})`;
        }).join(" · ");
        const title = `${d.date} — ${d.correct} of ${d.total} (${wpPct(d.pct)}) · ${tipBuckets}`;
        const label = n <= 16 || i % 2 === 0 ? d.date.slice(5) : "";
        return `<g class="wp-chart-bar${on ? " on" : ""}" data-date="${escapeHtml(d.date)}" role="button" tabindex="0">
          <title>${escapeHtml(title)}</title>
          <rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(
            1.2,
            h
          ).toFixed(1)}"/>
          <text x="${(x + barW / 2).toFixed(1)}" y="${Math.max(padT - 4, y - 4).toFixed(
            1
          )}" class="wp-chart-frac" text-anchor="middle">${d.correct}/${d.total}</text>
          ${
            label
              ? `<text x="${(x + barW / 2).toFixed(1)}" y="${H - 8}" class="wp-chart-x" text-anchor="middle">${escapeHtml(
                  label
                )}</text>`
              : ""
          }
        </g>`;
      })
      .join("");
    return `<svg class="wp-daily-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="Daily WinProb hit rate">${grid}${bars}</svg>`;
  }

  function wpFocusBanner(focus, rec) {
    if (!focus) return "";
    if (focus.kind === "day") {
      const day = (rec.daily || []).find((d) => d.date === focus.date);
      if (!day) return "";
      return `<div class="wp-focus-banner">
        <div>
          <span class="wp-focus-title">${escapeHtml(day.date)} · ${escapeHtml(wpRecordLine(day))}</span>
          <span class="wp-focus-sub">${WP_BUCKETS.map((key) => {
            const b = (day.buckets || {})[key];
            return b && b.total ? `${key} ${b.correct}–${b.wrong}` : "";
          })
            .filter(Boolean)
            .join(" · ")}</span>
        </div>
        <button type="button" class="wp-focus-clear">Clear</button>
      </div>`;
    }
    const league = focus.league;
    const block = league
      ? (rec.leagues || []).find((g) => g.chiclet === league || g.slug === league)
      : rec;
    const buckets = (focus.window === "season" ? block?.season : block?.last30)?.buckets || {};
    const b = buckets[focus.bucket];
    const who = league || (focus.window === "season" ? "Season" : "All");
    return `<div class="wp-focus-banner">
      <div>
        <span class="wp-focus-title">${escapeHtml(who)} · ${escapeHtml(focus.bucket)} · ${escapeHtml(
          wpRecordLine(b)
        )}</span>
        <span class="wp-focus-sub">Click a chip or bar to pin those graded picks</span>
      </div>
      <button type="button" class="wp-focus-clear">Clear</button>
    </div>`;
  }

  function filterWpPicks(picks, focus, rec) {
    const rows = picks || [];
    const cutoff = rec?.cutoff || "";
    if (!focus) {
      const recent = cutoff ? rows.filter((r) => r.date >= cutoff) : rows;
      return recent.slice(-20).reverse();
    }
    return rows
      .filter((r) => {
        if (focus.kind === "day") return r.date === focus.date;
        if (focus.league && r.league_chiclet !== focus.league && r.league !== focus.league) {
          return false;
        }
        if ((focus.window || "last30") !== "season" && cutoff && r.date < cutoff) return false;
        return (r.bucket || "") === focus.bucket;
      })
      .slice()
      .reverse();
  }

  function wpProbBarHtml(probs) {
    if (!probs) {
      return `<span class="wp-nomodel">No EPL model mapping for this fixture.</span>`;
    }
    const h = Math.round(probs.home * 100);
    const d = Math.round(probs.draw * 100);
    const a = Math.max(0, 100 - h - d);
    return `
      <span class="wp-bar" aria-hidden="true">
        <i class="wp-seg wp-seg-h" style="width:${h}%"></i>
        <i class="wp-seg wp-seg-d" style="width:${d}%"></i>
        <i class="wp-seg wp-seg-a" style="width:${a}%"></i>
      </span>
      <span class="wp-pcts">
        <span class="wp-pct-h" title="Home win">H ${wpPct(probs.home)}</span>
        <span class="wp-pct-d" title="Draw">D ${wpPct(probs.draw)}</span>
        <span class="wp-pct-a" title="Away win">A ${wpPct(probs.away)}</span>
      </span>
    `;
  }

  function buildWpChiclet(f) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className =
      "match-chiclet wp-chiclet" + (state.selectedWpId === f.event_id ? " on" : "");
    btn.setAttribute("role", "listitem");
    btn.dataset.eventId = f.event_id;
    btn.title = "Double-click for last five games + head-to-head";
    const kick = f.start
      ? new Date(f.start).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
      : "TBD";
    const pickBit =
      f.pick && f.probs
        ? `<span class="wp-pick">Pick <b class="wp-pick-${f.pick}">${escapeHtml(
            f.pick === "draw" ? "Draw" : shortName(f.pick_team || "")
          )}</b> ${wpPct(f.pick_prob)}</span>`
        : "";
    btn.innerHTML = `
      <span class="mc-top">
        <span class="wp-kick">${escapeHtml(kick)}</span>
        <span class="mc-top-right">
          <span class="mc-league">${escapeHtml(f.league_chiclet || "EPL")}</span>
          ${collapseToggleHtml(f.event_id)}
        </span>
      </span>
      <span class="mc-teams">
        <span class="mc-home"><span class="mc-name">${escapeHtml(shortName(f.home))}</span><i class="mc-key mc-key-home" title="Home"></i></span>
        <span class="wp-vs">vs</span>
        <span class="mc-away"><i class="mc-key mc-key-away" title="Away"></i><span class="mc-name">${escapeHtml(shortName(f.away))}</span></span>
      </span>
      ${wpProbBarHtml(f.probs)}
      ${pickBit}
    `;
    btn.addEventListener("click", () => {
      state.selectedWpId = f.event_id;
      document
        .querySelectorAll("#wpFixtures .wp-chiclet")
        .forEach((el) => el.classList.toggle("on", el.dataset.eventId === String(f.event_id)));
    });
    btn.addEventListener("dblclick", () => openWpDetail(f));
    bindCollapse(btn);
    return btn;
  }

  function renderWinprob() {
    const data = state.winprob;
    if (!data) return;

    const rec = data.record || {};
    const todayIso = new Date().toISOString().slice(0, 10);
    const windowLabel =
      rec.anchor && rec.anchor !== todayIso
        ? `last ${rec.window_days || 30} days (to ${rec.anchor})`
        : `last ${rec.window_days || 30} days`;
    const last30 = rec.last30 || {};
    const daysWith = (rec.daily || []).length;
    const leagueRows = (rec.leagues || [])
      .map((g) => {
        const line = g.last30?.total
          ? `${g.last30.correct}–${g.last30.wrong} (${wpPct(g.last30.pct)})`
          : "no graded picks";
        return `<div class="wp-league-row">
          <span class="league-chiclet-tag">${escapeHtml(g.chiclet)}</span>
          <span class="wp-league-line">${escapeHtml(line)}</span>
          ${wpBucketRow((g.last30 && g.last30.buckets) || {}, g.chiclet, "last30")}
        </div>`;
      })
      .join("");

    const focusDate = state.wpFocus && state.wpFocus.kind === "day" ? state.wpFocus.date : "";
    $("#wpRecord").innerHTML = `
      <div class="wp-record-board">
        <div class="wp-record-head">
          <span class="wp-record-label">WinProb record — ${escapeHtml(windowLabel)}</span>
          <span class="wp-record-meta">${daysWith} days with picks · ${last30.total || 0} picks</span>
        </div>
        <div class="wp-record-main">${escapeHtml(wpRecordLine(last30))}</div>
        ${wpBucketRow(last30.buckets || {}, "", "last30")}
        <div class="wp-record-season">season ${escapeHtml(wpRecordLine(rec.season))}</div>
        ${
          rec.season?.buckets
            ? `<div class="wp-season-buckets">${wpBucketRow(rec.season.buckets, "", "season")}</div>`
            : ""
        }
        <div class="wp-league-records">${leagueRows || ""}</div>
        <div class="wp-daily-chart" id="wpDailyChart">${wpDailyChartSvg(rec.daily || [], focusDate)}</div>
        ${wpFocusBanner(state.wpFocus, rec)}
      </div>`;
    bindWpRecord($("#wpRecord"), rec);

    const grid = $("#wpFixtures");
    grid.innerHTML = "";
    const fixtures = data.fixtures || [];
    if (!fixtures.length) {
      grid.innerHTML = `<p class="lede empty-live">No scheduled EPL fixtures in the next ${data.days || 8} days.</p>`;
    }
    const byDay = new Map();
    for (const f of fixtures) {
      const d = f.start ? new Date(f.start) : null;
      const key = d
        ? d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" })
        : "Date TBD";
      if (!byDay.has(key)) byDay.set(key, []);
      byDay.get(key).push(f);
    }
    for (const [day, list] of byDay) {
      const groupKey = `group:wp:${day}`;
      const block = document.createElement("div");
      block.className = "match-chiclet-league";
      block.dataset.groupKey = groupKey;
      block.innerHTML = `<div class="match-chiclet-league-label" role="button" tabindex="0" title="Collapse or expand this day"><span class="league-chiclet-tag">${escapeHtml(day)}</span> ${list.length} scheduled${collapseToggleHtml(groupKey)}</div>`;
      const wrap = document.createElement("div");
      wrap.className = "match-chiclet-row";
      for (const f of list) wrap.appendChild(buildWpChiclet(f));
      block.appendChild(wrap);
      bindGroupCollapse(block, groupKey);
      grid.appendChild(block);
    }

    const picks = rec.picks || data.recent_results || [];
    const focused = filterWpPicks(picks, state.wpFocus, rec);
    const title = state.wpFocus ? "Pinned graded picks" : "Recent graded picks";
    renderWpResults(focused, title);
  }

  function bindWpRecord(root, rec) {
    if (!root) return;
    root.querySelectorAll(".wp-bucket:not([disabled])").forEach((btn) => {
      btn.addEventListener("click", () => {
        const bucket = btn.dataset.bucket;
        const league = btn.dataset.league || "";
        const next = {
          kind: "bucket",
          bucket,
          league,
          window: btn.dataset.window || "last30",
        };
        const cur = state.wpFocus;
        const same =
          cur &&
          cur.kind === "bucket" &&
          cur.bucket === next.bucket &&
          String(cur.league || "") === String(next.league || "") &&
          (cur.window || "last30") === next.window;
        state.wpFocus = same ? null : next;
        renderWinprob();
      });
    });
    root.querySelectorAll(".wp-chart-bar").forEach((g) => {
      const activate = () => {
        const date = g.getAttribute("data-date");
        const cur = state.wpFocus;
        state.wpFocus = cur && cur.kind === "day" && cur.date === date ? null : { kind: "day", date };
        renderWinprob();
      };
      g.addEventListener("click", activate);
      g.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          activate();
        }
      });
    });
    root.querySelector(".wp-focus-clear")?.addEventListener("click", () => {
      state.wpFocus = null;
      renderWinprob();
    });
  }

  function renderWpResults(rows, title) {
    const box = $("#wpResults");
    if (!rows.length) {
      box.innerHTML = state.wpFocus
        ? `<div class="concede-title">${escapeHtml(title || "Pinned graded picks")}</div><p class="lede empty-live">No picks in this slice.</p>`
        : "";
      return;
    }
    const items = rows
      .map((r) => {
        const mark = r.correct
          ? `<span class="wp-mark hit" title="Pick was right">✓</span>`
          : `<span class="wp-mark miss" title="Pick was wrong">✗</span>`;
        const league = r.league_chiclet
          ? `<span class="wp-result-league">${escapeHtml(r.league_chiclet)}</span>`
          : "";
        return `<div class="wp-result-row${r.correct ? " hit" : " miss"}">
          ${mark}
          <span class="date">${escapeHtml(r.date)}</span>
          ${league}
          <span class="teams">${escapeHtml(r.home)} vs ${escapeHtml(r.away)}</span>
          <span class="meta">picked <b>${escapeHtml(r.pick === "draw" ? "Draw" : r.pick_team)}</b> ${wpPct(r.pick_prob)} · ${escapeHtml(r.bucket || "")} · FT ${escapeHtml(r.ft)}</span>
        </div>`;
      })
      .join("");
    box.innerHTML = `<div class="concede-title">${escapeHtml(title || "Recent graded picks")}</div>${items}`;
  }

  function wpFormRows(form) {
    const rows = (form.last5 || [])
      .map(
        (g) => `<div class="wp-form-row">
          <span class="wp-form-badge ${g.result.toLowerCase()}">${g.result}</span>
          <span class="date">${escapeHtml(g.date)}</span>
          <span class="teams">${escapeHtml(g.venue)} · ${escapeHtml(g.home)} ${escapeHtml(g.ft)} ${escapeHtml(g.away)}</span>
        </div>`
      )
      .join("");
    const s = form.season || {};
    const seasonLine = s.played
      ? `P${s.played} · W${s.wins} D${s.draws} L${s.losses} · GF ${s.gf} GA ${s.ga}`
      : "No season games yet";
    return `<div class="wp-form-col">
      <div class="wp-form-title">${escapeHtml(form.team)}</div>
      <div class="wp-form-season">${escapeHtml(seasonLine)}</div>
      ${rows || `<p class="concede-lede">No mapped games.</p>`}
    </div>`;
  }

  async function openWpDetail(f) {
    const box = $("#wpDetail");
    box.hidden = false;
    box.innerHTML = `<p class="lede">Loading ${escapeHtml(f.home)} vs ${escapeHtml(f.away)}…</p>`;
    const qs = new URLSearchParams({
      home: f.home,
      away: f.away,
      home_id: f.home_id || "",
      away_id: f.away_id || "",
    });
    try {
      const d = await (await fetch(`/api/winprob/detail?${qs}`)).json();
      if (d.error) {
        box.innerHTML = `<p class="lede">${escapeHtml(d.error)}</p>`;
        return;
      }
      const p = d.prediction || {};
      const kick = f.start
        ? new Date(f.start).toLocaleString([], {
            weekday: "short",
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })
        : "TBD";
      const h2h = (d.h2h || [])
        .map(
          (g) => `<div class="wp-form-row wp-h2h-row">
            <span class="date">${escapeHtml(g.date)}</span>
            <span class="teams">${escapeHtml(g.home)} ${escapeHtml(g.ft)} ${escapeHtml(g.away)}</span>
          </div>`
        )
        .join("");
      box.innerHTML = `
        <div class="wp-detail-head">
          <div class="concede-title">${escapeHtml(d.home_fd)} vs ${escapeHtml(d.away_fd)} · ${escapeHtml(kick)}</div>
          <button type="button" class="wp-detail-close" id="wpDetailClose" title="Close">✕</button>
        </div>
        <p class="concede-lede">
          Model pick <b style="color:var(--accent)">${escapeHtml(p.pick === "draw" ? "Draw" : p.pick_team || "—")}</b>
          at <b>${wpPct(p.pick_prob)}</b>
          · expected goals <b class="wp-pct-h">${Number(p.lambda_home || 0).toFixed(2)}</b>–<b class="wp-pct-a">${Number(p.lambda_away || 0).toFixed(2)}</b>
        </p>
        ${wpProbBarHtml(p.probs)}
        <div class="wp-form-grid">
          ${wpFormRows(d.home_form || { team: d.home_fd, last5: [] })}
          ${wpFormRows(d.away_form || { team: d.away_fd, last5: [] })}
        </div>
        ${h2h ? `<div class="wp-form-title" style="margin-top:0.9rem">Head-to-head</div>${h2h}` : ""}
      `;
      $("#wpDetailClose").addEventListener("click", () => {
        box.hidden = true;
        box.innerHTML = "";
      });
      box.scrollIntoView({ behavior: "smooth", block: "nearest" });
    } catch (err) {
      box.innerHTML = `<p class="lede">Could not load fixture detail.</p>`;
    }
  }

  function localTodayIso() {
    const d = new Date();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${d.getFullYear()}-${mm}-${dd}`;
  }

  function parseMatchDay(m) {
    if (m.start) {
      const d = new Date(m.start);
      if (!Number.isNaN(d.getTime())) {
        const mm = String(d.getMonth() + 1).padStart(2, "0");
        const dd = String(d.getDate()).padStart(2, "0");
        return `${d.getFullYear()}-${mm}-${dd}`;
      }
    }
    if (m.iso_date) return m.iso_date;
    const raw = String(m.date || "").trim();
    const hit = raw.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (hit) return `${hit[3]}-${hit[2].padStart(2, "0")}-${hit[1].padStart(2, "0")}`;
    return "";
  }

  function isTodayMatch(m) {
    const day = parseMatchDay(m);
    return Boolean(day) && day === localTodayIso();
  }

  function matchKickoffLabel(m) {
    if (!m.start) return "Scheduled";
    const d = new Date(m.start);
    if (Number.isNaN(d.getTime())) return "Scheduled";
    return d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  }

  function appendMatchSection(list, title) {
    const head = document.createElement("div");
    head.className = "match-day-label";
    head.textContent = title;
    list.appendChild(head);
  }

  function appendMatchRow(list, m) {
    const selectable = Boolean(m.match_id) && !m.scheduled;
    const el = document.createElement(selectable ? "button" : "div");
    if (selectable) el.type = "button";
    el.className =
      "match-row" +
      (isTodayMatch(m) ? " today-row" : "") +
      (m.scheduled ? " scheduled-row" : "") +
      (m.match_id === state.selectedId ? " selected" : "");
    const meta = m.scheduled
      ? `${matchKickoffLabel(m)} · scheduled`
      : `FT ${escapeHtml(m.ft)} · ${escapeHtml(m.shots)}`;
    el.innerHTML = `
      <span class="date">${escapeHtml(m.date)}</span>
      <span class="teams">${escapeHtml(m.home)} vs ${escapeHtml(m.away)}</span>
      <span class="meta">${meta}</span>
    `;
    if (selectable) {
      el.addEventListener("click", () => selectMatch(m.match_id, true));
    }
    list.appendChild(el);
  }

  function renderMatches() {
    const q = ($("#matchFilter").value || "").trim().toLowerCase();
    const list = $("#matchList");
    list.innerHTML = "";
    const rows = state.matches.filter((m) => {
      if (m.is_preset) return false;
      if (!q) return true;
      return `${m.home} ${m.away} ${m.date}`.toLowerCase().includes(q);
    });
    const todayRows = rows
      .filter(isTodayMatch)
      .sort((a, b) => (a.start || "").localeCompare(b.start || "") || (a.home || "").localeCompare(b.home || ""));
    const restRows = rows
      .filter((m) => !isTodayMatch(m) && !m.scheduled)
      .sort((a, b) => (parseMatchDay(b) || "").localeCompare(parseMatchDay(a) || "") || (a.home || "").localeCompare(b.home || ""));
    if (todayRows.length) {
      appendMatchSection(list, "Today");
      for (const m of todayRows) appendMatchRow(list, m);
    }
    if (restRows.length) {
      if (todayRows.length) appendMatchSection(list, "All matches");
      for (const m of restRows) appendMatchRow(list, m);
    }
  }

  async function selectMatch(matchId, goSimilar) {
    state.selectedId = matchId;
    state.selectedSimilarLive = null;
    if (state.similarTimer) clearInterval(state.similarTimer);
    state.minute = Number($("#cutMinute").value) || 53;
    renderMatches();
    renderSimilarTabChiclets({ soft: true });
    const snapRes = await fetch(
      `/api/snapshot?match_id=${encodeURIComponent(matchId)}&minute=${state.minute}`
    );
    const snap = await snapRes.json();
    const simRes = await fetch(
      `/api/similar?match_id=${encodeURIComponent(matchId)}&minute=${state.minute}`
    );
    const sim = await simRes.json();
    $("#freezeTitle").textContent = `${snap.home} vs ${snap.away}`;
    $("#freezeLabel").textContent = `${state.minute}' · ${snap.label}`;
    $("#freezeMeta").textContent = `Frozen snapshot · score ${snap.snapshot.home_goals}-${snap.snapshot.away_goals}`;
    renderGoalContext(sim.situation || { goals: [] });
    renderScorelineEval(sim.scorelines);
    $("#concedeSummary").hidden = true;
    $("#concedeSummary").innerHTML = "";
    renderSimilar(sim.hits || []);
    if (goSimilar) switchTab("similar");
  }

  function renderSimilar(hits) {
    const list = $("#similarList");
    list.innerHTML = "";
    if (!hits.length) {
      list.innerHTML = `<p class="lede">No lookalikes yet — warm a season or pick another cut.</p>`;
      return;
    }
    const head = document.createElement("div");
    head.className = "concede-title";
    head.style.marginBottom = "0.5rem";
    head.textContent = "Snapshot lookalikes";
    list.appendChild(head);
    for (const h of hits) {
      const row = document.createElement("div");
      row.className = "similar-row";
      const s = h.snapshot || {};
      row.innerHTML = `
        <span class="score">${h.score.toFixed(3)}</span>
        <span class="date">${h.date}</span>
        <span class="teams">${h.home} vs ${h.away}</span>
        <span class="meta">${h.label} · FT ${h.ft}</span>
      `;
      // richer line under teams via title
      row.title = `${h.home} ${s.home_shots || 0}/${s.home_sot || 0} vs ${h.away} ${s.away_shots || 0}/${s.away_sot || 0}`;
      list.appendChild(row);
    }
  }

  function syncSelectedLive(all, key, onGone) {
    const selected = state[key];
    if (!selected) return;
    const updated = all.find((m) => m.event_id === selected.event_id);
    if (updated) state[key] = updated;
    else {
      state[key] = null;
      onGone();
    }
  }

  // ---------------------------------------------------------------------------
  // 0-0 HT tab — archived goalless first halves + live lookalike matching
  // ---------------------------------------------------------------------------

  function stopHalftimeTimer() {
    if (state.htTimer) clearInterval(state.htTimer);
    state.htTimer = null;
  }

  function htIsActive() {
    const panel = $("#panel-halftime");
    return !!panel && !panel.hidden;
  }

  function htWhen(rec) {
    const d = rec?.start ? new Date(rec.start) : null;
    if (!d || Number.isNaN(d.getTime())) return rec?.date || "";
    return d.toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }

  function htStatPair(label, h, a) {
    return `<span class="mc-stat" title="${label} — home vs away"><span class="mc-stat-label">${label}</span><b class="mc-h">${h}</b><span class="mc-stat-sep">–</span><b class="mc-a">${a}</b></span>`;
  }

  function htCutStats(fh) {
    const h = fh?.home || {};
    const a = fh?.away || {};
    const xg = fh?.has_xg === false ? htStatPair("xG", "—", "—") : htStatPair("xG", Number(h.xg || 0).toFixed(2), Number(a.xg || 0).toFixed(2));
    return (
      htStatPair("Shots", h.shots || 0, a.shots || 0) +
      htStatPair("On target", h.sot || 0, a.sot || 0) +
      htStatPair("Blocked", h.blocked || 0, a.blocked || 0) +
      htStatPair("Corners", h.corners || 0, a.corners || 0) +
      xg
    );
  }

  function htXgChart(tl, hasXg) {
    if (hasXg === false) {
      return `<span class="mc-xg ht-no-xg" title="ESPN publishes no expected-goals feed for this competition">no xG feed for this league</span>`;
    }
    return `<span class="mc-xg" aria-label="First-half expected goals">${xgSvg(tl)}</span>`;
  }

  // p10–p90 range drawn as a bar on a fixed scale, median as a tick.
  function htBandLine(label, band, digits, scaleMax) {
    if (!band) return "";
    const f = (v) => Number(v || 0).toFixed(digits);
    const pct = (v) => Math.max(0, Math.min(100, (Number(v || 0) / scaleMax) * 100));
    const left = pct(band.p10);
    const width = Math.max(1.5, pct(band.p90) - left);
    return `<div class="ht-band">
      <span class="ht-band-label">${label}</span>
      <span class="ht-band-bar" aria-hidden="true"><i style="left:${left.toFixed(1)}%;width:${width.toFixed(1)}%"></i><em style="left:${pct(band.p50).toFixed(1)}%"></em></span>
      <span class="ht-band-range"><b>${f(band.p10)}</b>–<b>${f(band.p90)}</b></span>
      <span class="ht-band-med">med ${f(band.p50)}</span>
    </div>`;
  }

  function htOutcomeBar(o) {
    if (!o) return "";
    const h = Number(o.home_win_pct) || 0;
    const d = Number(o.draw_pct) || 0;
    const a = Math.max(0, 100 - h - d);
    return `<div class="ht-outcome-bar" role="img" aria-label="Full-time results: home ${h}%, draw ${d}%, away ${a}%">
      <i class="home" style="width:${h}%"><span>H ${h}%</span></i><i class="draw" style="width:${d}%"><span>D ${d}%</span></i><i class="away" style="width:${a}%"><span>A ${a}%</span></i>
    </div>`;
  }

  function htOutcomePills(o) {
    if (!o) return "";
    const fg = o.first_2h_goal_pct || {};
    return `<div class="ht-pills">
      <span class="ht-pill"><b>${o.any_2h_goal_pct}%</b> saw a goal after the break</span>
      <span class="ht-pill"><b>${o.ended_0_0_pct}%</b> stayed 0-0</span>
      <span class="ht-pill"><b>${o.over_1_5_pct}%</b> went over 1.5</span>
      <span class="ht-pill"><b>${Number(o.avg_2h_goals || 0).toFixed(2)}</b> 2H goals avg</span>
      <span class="ht-pill" title="Minute window of the first second-half goal, share of all 0-0 halves">1st goal <b>46–60′ ${fg["46-60"] || 0}%</b> · <b>61–75′ ${fg["61-75"] || 0}%</b> · <b>76–90′ ${fg["76-90+"] || 0}%</b></span>
      ${o.with_first_goal ? `<span class="ht-pill" title="When a goal did come, how often the side with more first-half xG scored it"><b>${o.xg_leader_scored_first_pct}%</b> first goal to the xG leader</span>` : ""}
    </div>`;
  }

  function htProfileHtml(p, opts = {}) {
    if (!p || !p.n) {
      return `<div class="ht-card ht-empty">${escapeHtml(opts.empty || "No 0-0 first halves archived yet — full-time games land here as they finish, or hit Backfill.")}</div>`;
    }
    const hasXg = Number(p.n_xg) > 0;
    const curve = hasXg
      ? (p.xg_curve || [])
          .map((c) => `<span class="ht-pill">by ${c.minute}′ xG <b>${Number(c.p10).toFixed(2)}–${Number(c.p90).toFixed(2)}</b></span>`)
          .join("") +
        (p.n_xg < p.n ? `<span class="ht-pill" title="Leagues without an ESPN xG feed are left out of the xG bands">xG from <b>${p.n_xg}</b> halves with an xG feed</span>` : "")
      : `<span class="ht-pill">no xG feed for these leagues</span>`;
    const s = p.sides || {};
    const xgSide = (side) => (hasXg ? ` · xG ${Number(s[side]?.xg || 0).toFixed(2)}` : "");
    const minuteBit = p.minute && p.minute < 45 ? ` · cut at ${p.minute}′` : "";
    return `<div class="ht-card">
      <div class="ht-card-head">
        <span class="ht-card-title">${escapeHtml(opts.title || "What a 0-0 first half looks like")}</span>
        <span class="ht-card-n">${p.n} halves${minuteBit}</span>
      </div>
      <div class="ht-card-body">
        <div class="ht-bands">
          <div class="ht-sub">80% of them fall inside these bands · both teams combined · p10–p90</div>
          ${htBandLine("Shots", p.bands?.shots, 0, 20)}
          ${htBandLine("On target", p.bands?.sot, 0, 8)}
          ${htBandLine("Blocked", p.bands?.blocked, 0, 8)}
          ${htBandLine("Corners", p.bands?.corners, 0, 12)}
          ${hasXg ? htBandLine("xG", p.bands?.xg, 2, 2) : ""}
          <div class="ht-sides">
            <span class="mc-h">home avg ${Number(s.home?.shots || 0).toFixed(1)} sh · ${Number(s.home?.sot || 0).toFixed(1)} sot${xgSide("home")}</span>
            <span class="mc-a">away avg ${Number(s.away?.shots || 0).toFixed(1)} sh · ${Number(s.away?.sot || 0).toFixed(1)} sot${xgSide("away")}</span>
          </div>
          <div class="ht-pills">${curve}</div>
        </div>
        <div class="ht-outcomes">
          <div class="ht-sub">After the break · full-time results</div>
          ${htOutcomeBar(p.outcomes)}
          ${htOutcomePills(p.outcomes)}
        </div>
      </div>
    </div>`;
  }

  function htGoalsHtml(goals) {
    if (!goals || !goals.length) return `<span class="ht-g none">stayed 0-0</span>`;
    return goals
      .map((g) => {
        const who = g.player ? shortName(g.player) : g.kind === "own_goal" ? "Own goal" : "Goal";
        const tag = g.kind === "own_goal" ? ` <span class="mc-bl-tag og">OG</span>` : "";
        return `<span class="ht-g ${g.team === "away" ? "away" : "home"}"><span class="ht-g-min">${escapeHtml(g.clock || `${g.minute}'`)}</span> ${escapeHtml(who)}${tag}</span>`;
      })
      .join("");
  }

  function htArchiveCard(rec) {
    const tl = rec.timeline || {};
    return `<div class="match-chiclet match-chiclet-tl match-chiclet-ft ht-chiclet" role="listitem" data-event-id="${escapeHtml(rec.event_id || "")}">
      <span class="mc-top">
        <span class="mc-top-left">
          <span class="mc-live-badge mc-ft-badge" title="Level at the break"><span class="mc-clock-text">HT 0-0</span></span>
          <span class="mc-ft-when">${escapeHtml(htWhen(rec))}</span>
        </span>
        <span class="mc-top-right"><span class="mc-league">${escapeHtml(rec.league_chiclet || "")}</span></span>
      </span>
      <span class="mc-teams">
        <span class="mc-home"><span class="mc-name">${escapeHtml(shortName(rec.home))}</span><i class="mc-key mc-key-home" title="Home — green in charts"></i></span>
        <span class="mc-score" title="Full-time score"><b class="mc-score-h">${rec.ft_home}</b><span class="mc-score-sep">–</span><b class="mc-score-a">${rec.ft_away}</b><span class="ht-ft-tag">FT</span></span>
        <span class="mc-away"><i class="mc-key mc-key-away" title="Away — blue in charts"></i><span class="mc-name">${escapeHtml(shortName(rec.away))}</span></span>
      </span>
      <div class="ht-2h"><span class="ht-2h-label">2H</span>${htGoalsHtml(rec.second_half_goals)}</div>
      <span class="mc-stats">${htCutStats(rec.first_half)}</span>
      <div class="mc-charts ht-charts">
        <span class="mc-timeline" aria-label="First-half event timeline">${timelineSvg(tl)}</span>
        ${htXgChart(tl, rec.has_xg)}
      </div>
    </div>`;
  }

  function htFilterLabel() {
    const board = state.htBoard;
    if (!(state.htFilter instanceof Set) || !board) return "all leagues";
    const labels = (board.chiclets || []).filter((c) => state.htFilter.has(c.slug)).map((c) => c.label);
    return labels.join(", ") || "all leagues";
  }

  function renderHtLeagueChiclets() {
    const row = $("#htLeagueChiclets");
    row.innerHTML = "";
    const board = state.htBoard;
    if (!board) return;
    const filter = state.htFilter;
    const allBtn = document.createElement("button");
    allBtn.type = "button";
    allBtn.className = "chiclet" + (filter == null ? " on" : "");
    allBtn.innerHTML = `<span class="chiclet-label">ALL</span><span class="chiclet-count">${board.zero_total || 0}</span>`;
    allBtn.addEventListener("click", () => {
      state.htFilter = null;
      refreshHalftime();
    });
    row.appendChild(allBtn);
    for (const c of board.chiclets || []) {
      const n = Number(c.count) || 0;
      const active = filter instanceof Set && filter.has(c.slug);
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "chiclet" + (active ? " on" : "") + (!n ? " dim" : "");
      btn.disabled = !n && !active;
      btn.title = `${c.archived || 0} archived games · ${n} were 0-0 at half time`;
      btn.innerHTML = `<span class="chiclet-label">${escapeHtml(c.label)}</span><span class="chiclet-count">${n}</span>`;
      btn.addEventListener("click", () => {
        if (!n) return;
        if (state.htFilter instanceof Set && state.htFilter.has(c.slug) && state.htFilter.size === 1) {
          state.htFilter = null;
        } else {
          state.htFilter = new Set([c.slug]);
        }
        refreshHalftime();
      });
      row.appendChild(btn);
    }
  }

  function renderHtArchive() {
    const board = state.htBoard;
    const grid = $("#htArchiveGrid");
    const profile = $("#htProfile");
    if (!board) return;
    profile.innerHTML = htProfileHtml(board.profile, {
      title: `What a 0-0 first half looks like — ${htFilterLabel()}`,
    });
    grid.innerHTML = "";
    const leagues = board.leagues || [];
    if (!leagues.length) {
      const running = board.backfill?.running;
      grid.innerHTML = `<p class="lede empty-live">${
        running
          ? "Backfilling recent full-time games from ESPN — 0-0 halves appear here as they land."
          : "No 0-0 first halves archived for this filter yet."
      }</p>`;
      return;
    }
    for (const g of leagues) {
      const o = g.profile?.outcomes || {};
      const section = document.createElement("div");
      section.className = "match-chiclet-league";
      section.innerHTML = `
        <div class="match-chiclet-league-label">
          <span class="league-chiclet-tag">${escapeHtml(g.chiclet || "")}</span>
          <span>${escapeHtml(g.name || g.slug)}</span>
          <span class="league-count">${g.matches.length} × 0-0 HT · ${o.ended_0_0_pct ?? 0}% stayed 0-0 · ${o.any_2h_goal_pct ?? 0}% saw a 2H goal${
            Number(g.profile?.n_xg) > 0 ? ` · median xG ${Number(g.profile?.bands?.xg?.p50 || 0).toFixed(2)}` : " · no xG feed"
          }</span>
        </div>
        <div class="match-chiclet-row">${g.matches.map(htArchiveCard).join("")}</div>`;
      grid.appendChild(section);
    }
  }

  function htFirstHalfClock(m) {
    const c = String(m?.clock || "").toUpperCase();
    if (c.includes("HT") || c.includes("HALF")) return true;
    const mm = c.match(/(\d+)/);
    if (!mm) return true; // just kicked off, no clock yet
    return Number(mm[1]) <= 45;
  }

  function htLiveZeroRows() {
    return flatLiveMatches(state.htFilter, "live").filter(
      (m) => !Number(m.home_score) && !Number(m.away_score) && htFirstHalfClock(m)
    );
  }

  function htLookalikeHtml(rec, minute) {
    const tl = { ...(rec.timeline || {}), elapsed_seconds: Math.max(1, minute) * 60 };
    const cut = rec.cut?.total || {};
    const pct = Number(rec.match_pct) || 0;
    return `<div class="ht-look" style="--pct:${pct}">
      <span class="ht-look-pct" title="Similarity of the first ${minute}′ — shots, on target, blocked, corners, xG shape">${pct}%</span>
      <span class="ht-look-body">
        <span class="ht-look-head">
          <span class="mc-league">${escapeHtml(rec.league_chiclet || "")}</span>
          <span class="ht-look-when">${escapeHtml(htWhen(rec))}</span>
          <span class="ht-look-teams"><span class="mc-h">${escapeHtml(shortName(rec.home))}</span> <b>${rec.ft_home}–${rec.ft_away}</b> <span class="mc-a">${escapeHtml(shortName(rec.away))}</span> <span class="ht-ft-tag">FT</span></span>
        </span>
        <span class="ht-look-cut">at ${minute}′ · ${cut.shots || 0} sh · ${cut.sot || 0} sot · ${cut.corners || 0} ck${
          rec.has_xg === false ? " · no xG feed" : ` · xG ${Number(cut.xg || 0).toFixed(2)}`
        }</span>
        <span class="ht-2h"><span class="ht-2h-label">2H</span>${htGoalsHtml(rec.second_half_goals)}</span>
      </span>
      <span class="ht-look-strip">${timelineSvg(tl)}</span>
    </div>`;
  }

  function htBandVerdict(value, band, label, digits) {
    if (!band) return "";
    const v = Number(value) || 0;
    const f = (x) => Number(x || 0).toFixed(digits);
    const where = v < band.p10 ? "quieter than" : v > band.p90 ? "busier than" : "inside";
    const cls = where === "inside" ? "in" : "out";
    return `<span class="ht-pill ht-verdict ${cls}">${label} <b>${f(v)}</b> — ${where} the 80% band (${f(band.p10)}–${f(band.p90)})</span>`;
  }

  function htLiveCardHtml(m, data) {
    const tl = { ...(data.timeline || {}), view_max_minute: 45, _ts: Date.now(), _syncedAt: Date.now() };
    const minute = Number(data.minute) || 1;
    const head = `<div class="ht-live-head">
        <span class="mc-live-badge"><span class="live-dot"></span><span class="mc-clock-text">${escapeHtml(m.clock || "LIVE")}</span></span>
        <span class="mc-league">${escapeHtml(m.league_chiclet || "")}</span>
        <span class="ht-live-teams"><span class="mc-h">${escapeHtml(m.home)}</span> <b>0–0</b> <span class="mc-a">${escapeHtml(m.away)}</span></span>
      </div>`;
    if (!data.is_zero_zero_first_half) {
      return `${head}<p class="ht-live-note">No longer a goalless first half (a goal landed or the second half is under way) — it drops from the 0-0 pool.</p>`;
    }
    if (!data.archive_n) {
      return `${head}<p class="ht-live-note">Nothing to compare against yet — the archive has no 0-0 first halves. Hit Backfill.</p>`;
    }
    const live = data.live || {};
    const pop = data.population || {};
    const rank = data.rank || {};
    const lo = data.lookalike_outcomes;
    const looks = data.lookalikes || [];
    const early =
      minute < 10
        ? `<p class="ht-live-note">Early doors — with ${minute}′ played most archived halves still look alike; the match % separates as shots and corners land.</p>`
        : "";
    return `${head}${early}
      <span class="mc-stats">${htCutStats(live)}</span>
      <div class="mc-charts ht-charts">
        <span class="mc-timeline" aria-label="Live first-half event timeline">${timelineSvg(tl)}</span>
        ${htXgChart(tl, live.has_xg)}
      </div>
      <div class="ht-verdicts">
        <div class="ht-sub">Against ${pop.n || 0} archived 0-0 halves cut at ${minute}′ · all leagues</div>
        ${htBandVerdict(live.total?.shots, pop.bands?.shots, "Shots", 0)}
        ${htBandVerdict(live.total?.sot, pop.bands?.sot, "On target", 0)}
        ${live.has_xg && Number(pop.n_xg) > 0 ? htBandVerdict(live.total?.xg, pop.bands?.xg, "xG", 2) : ""}
        <span class="ht-pill">busier than <b>${rank.shots_pct || 0}%</b> on shots · <b>${rank.sot_pct || 0}%</b> on target${
          rank.xg_pct != null ? ` · <b>${rank.xg_pct}%</b> on xG` : ""
        }</span>
      </div>
      <div class="ht-look-summary">
        <div class="ht-sub">Closest ${looks.length} lookalikes · avg match <b>${data.avg_match_pct || 0}%</b> · how they finished</div>
        ${htOutcomeBar(lo)}
        ${htOutcomePills(lo)}
      </div>
      <div class="ht-looks">${looks.map((r) => htLookalikeHtml(r, minute)).join("")}</div>`;
  }

  async function loadHtSimilar(m, card) {
    try {
      const qs = liveQuery(m);
      qs.set("limit", "6");
      const data = await (await fetch(`/api/halftime/similar?${qs}`)).json();
      state.htSimilar[m.event_id] = data;
      if (!card.isConnected) return;
      card.innerHTML = htLiveCardHtml(m, data);
    } catch (err) {
      if (card.isConnected && !card.querySelector(".ht-live-head")) {
        card.innerHTML = `<div class="ht-live-loading">similar feed error — retrying…</div>`;
      }
    }
  }

  async function renderHtSimilar() {
    const wrap = $("#htSimilar");
    if (!state.live) await refreshLive();
    const rows = htLiveZeroRows();
    if (!rows.length) {
      wrap.innerHTML = `<p class="lede empty-live">No live 0-0 first halves right now — ${
        flatLiveMatches(null, "live").length
      } games in play. Cards appear here at kickoff while a game is still 0-0 in the first half, and drop off at the first goal or the restart.</p>`;
      return;
    }
    const wanted = new Set(rows.map((m) => String(m.event_id)));
    for (const el of [...wrap.querySelectorAll(".ht-live-card")]) {
      if (!wanted.has(el.dataset.eventId)) el.remove();
    }
    const stray = wrap.querySelector(".empty-live");
    if (stray) stray.remove();
    for (const m of rows) {
      let card = wrap.querySelector(`.ht-live-card[data-event-id="${CSS.escape(String(m.event_id))}"]`);
      if (!card) {
        card = document.createElement("div");
        card.className = "ht-live-card";
        card.dataset.eventId = String(m.event_id);
        card.innerHTML = `<div class="ht-live-loading">matching ${escapeHtml(m.home)} v ${escapeHtml(m.away)} against the archive…</div>`;
        wrap.appendChild(card);
      }
      loadHtSimilar(m, card);
    }
  }

  function htStampText(board) {
    const bf = board?.backfill || {};
    let bit = `${board?.zero_total || 0} × 0-0 HT of ${board?.archive_total || 0} archived`;
    if (bf.running) {
      bit += ` · backfilling ${bf.days_back}d (${bf.archived || 0}/${Math.max(0, (bf.scanned || 0) - (bf.skipped || 0))} new)…`;
    }
    return bit;
  }

  function setHtScope(scope) {
    if (scope !== "archive" && scope !== "similar") return;
    state.htScope = scope;
    document.querySelectorAll(".ht-scope-btn").forEach((b) => b.classList.toggle("on", b.dataset.htscope === scope));
    refreshHalftime();
  }

  async function refreshHalftime() {
    const similar = state.htScope === "similar";
    $("#htProfile").hidden = similar;
    $("#htArchiveGrid").hidden = similar;
    $("#htSimilar").hidden = !similar;
    if (state.htLoading) return;
    state.htLoading = true;
    try {
      const q =
        state.htFilter instanceof Set && state.htFilter.size
          ? `?league=${encodeURIComponent([...state.htFilter].join(","))}`
          : "";
      const board = await (await fetch(`/api/halftime/zero${q}`)).json();
      state.htBoard = board;
      $("#htStamp").textContent = `${htStampText(board)} · updated ${new Date().toLocaleTimeString()}`;
      renderHtLeagueChiclets();
      if (similar) await renderHtSimilar();
      else renderHtArchive();
    } catch (err) {
      $("#htStamp").textContent = "0-0 archive error";
    } finally {
      state.htLoading = false;
    }
    stopHalftimeTimer();
    state.htTimer = setInterval(() => {
      if (document.hidden || !htIsActive()) return;
      if (state.htScope === "similar") renderHtSimilar();
      else if (state.htBoard?.backfill?.running) refreshHalftime();
    }, HT_POLL_MS);
  }

  async function triggerHtBackfill() {
    const btn = $("#htBackfill");
    if (btn) btn.disabled = true;
    try {
      await fetch("/api/halftime/backfill?days=30");
    } catch (err) {
      /* stamp shows the archive error state on the next refresh */
    }
    setTimeout(() => {
      if (btn) btn.disabled = false;
      refreshHalftime();
    }, 2500);
  }

  // ---------------------------------------------------------------------------
  // Live tab — quiet-start graphs (no SOT by 15′ → goals; lone 1H goal → window)
  // ---------------------------------------------------------------------------

  const QUIET_POLL_MS = 5 * 60 * 1000;

  function quietSelectedRow() {
    const board = state.quiet;
    if (!board) return null;
    if (state.quietLeague) {
      const hit = (board.leagues || []).find((l) => l.slug === state.quietLeague);
      if (hit) return hit;
    }
    return board.all || null;
  }

  function pctBarChartSvg(cats, series, opts = {}) {
    // cats: x labels; series: [{label, cls, pct: [], counts: []}] — one bar per series per category.
    const W = Math.max(360, cats.length * (56 + 34 * Math.max(0, series.length - 1)) + 60);
    const H = 190;
    const padL = 38;
    const padR = 10;
    const padT = 22;
    const padB = 30;
    const innerH = H - padT - padB;
    const innerW = W - padL - padR;
    const top = Math.max(10, ...series.flatMap((s) => s.pct));
    const yMax = Math.min(100, Math.ceil((top * 1.18) / 10) * 10);
    const slot = innerW / cats.length;
    const gap = 6;
    const bw = Math.min(34, (slot - 14 - gap * (series.length - 1)) / series.length);
    const y = (p) => padT + innerH - (p / yMax) * innerH;
    const ticks = [];
    const step = yMax > 60 ? 25 : yMax > 30 ? 10 : 5;
    for (let t = 0; t <= yMax; t += step) {
      ticks.push(`<line class="qs-grid" x1="${padL}" x2="${W - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/>
        <text class="qs-tick" x="${padL - 6}" y="${(y(t) + 3).toFixed(1)}" text-anchor="end">${t}%</text>`);
    }
    const groups = cats
      .map((cat, i) => {
        const x0 = padL + i * slot + (slot - (bw * series.length + gap * (series.length - 1))) / 2;
        const bars = series
          .map((s, j) => {
            const p = Number(s.pct[i] || 0);
            const n = Number(s.counts[i] || 0);
            const x = x0 + j * (bw + gap);
            const h = (p / yMax) * innerH;
            const title = `${s.label} · ${cat}: ${p.toFixed(0)}% (${n} ${n === 1 ? "game" : "games"})`;
            return `<g class="qs-bar ${s.cls}"><title>${escapeHtml(title)}</title>
              <rect x="${x.toFixed(1)}" y="${(y(p)).toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(h, p > 0 ? 2 : 0).toFixed(1)}" rx="2"/>
              <text class="qs-val" x="${(x + bw / 2).toFixed(1)}" y="${(y(p) - 4).toFixed(1)}" text-anchor="middle">${p.toFixed(0)}%</text>
              <text class="qs-n" x="${(x + bw / 2).toFixed(1)}" y="${(y(p) - 4 - 10).toFixed(1)}" text-anchor="middle">${n}</text>
            </g>`;
          })
          .join("");
        return `${bars}<text class="qs-cat" x="${(padL + i * slot + slot / 2).toFixed(1)}" y="${H - 10}" text-anchor="middle">${escapeHtml(cat)}</text>`;
      })
      .join("");
    return `<svg class="qs-svg" viewBox="0 0 ${W} ${H}" width="100%" height="${H}" role="img" aria-label="${escapeHtml(opts.aria || "")}">
      ${ticks.join("")}
      <line class="qs-axis" x1="${padL}" x2="${W - padR}" y1="${y(0).toFixed(1)}" y2="${y(0).toFixed(1)}"/>
      ${groups}
    </svg>`;
  }

  function quietGoalsChartHtml(row, board) {
    const q = row.quiet || {};
    const n = q.n || 0;
    const cats = board.goal_buckets || ["0", "1", "2", "3", "4+"];
    if (!n) {
      return `<div class="qs-chart"><div class="qs-chart-title">Goals after a quiet 15′</div><p class="qs-empty">No archived ${escapeHtml(row.label)} game has gone 15′ without a shot on target yet.</p></div>`;
    }
    const series = [
      { label: "goals by half-time", cls: "qs-ht", pct: q.ht?.pct || [], counts: q.ht?.counts || [] },
      { label: "goals at full-time", cls: "qs-ft", pct: q.ft?.pct || [], counts: q.ft?.counts || [] },
    ];
    const htZero = q.ht?.counts?.[0] || 0;
    const ftZero = q.ft?.counts?.[0] || 0;
    return `<div class="qs-chart">
      <div class="qs-chart-title">Goals after a quiet 15′ <span class="qs-chart-n">${n} ${n === 1 ? "game" : "games"} of ${row.archived} archived · ${escapeHtml(row.label)}</span></div>
      <div class="qs-key"><span><i class="qs-swatch qs-ht"></i> by half-time</span><span><i class="qs-swatch qs-ft"></i> at full-time</span><span class="qs-key-note">x = total goals · y = share of those games (count above)</span></div>
      ${pctBarChartSvg(cats, series, { aria: `Goal counts after no shot on target by ${board.minute}′ in ${row.label}` })}
      <div class="qs-foot">Still 0-0 at half-time: <b>${htZero}</b> of ${n} (${Math.round((100 * htZero) / n)}%) · stayed 0-0 to full-time: <b>${ftZero}</b> (${Math.round((100 * ftZero) / n)}%)</div>
    </div>`;
  }

  function oneGoalChartHtml(row, board) {
    const o = row.one_goal || {};
    const n = o.n || 0;
    const cats = board.windows || ["0-10", "10-20", "20-30", "30-40", "40-45", "45+"];
    if (!n) {
      return `<div class="qs-chart"><div class="qs-chart-title">One-goal first halves · when it came</div><p class="qs-empty">No archived ${escapeHtml(row.label)} first half has finished with exactly one goal yet.</p></div>`;
    }
    const series = [{ label: "lone 1H goal", cls: "qs-win", pct: o.pct || [], counts: o.counts || [] }];
    return `<div class="qs-chart">
      <div class="qs-chart-title">One-goal first halves · when it came <span class="qs-chart-n">${n} ${n === 1 ? "half" : "halves"} · ${escapeHtml(row.label)}</span></div>
      <div class="qs-key"><span><i class="qs-swatch qs-win"></i> minute window of the goal</span><span class="qs-key-note">45+ = first-half stoppage time · all games, not only quiet starts</span></div>
      ${pctBarChartSvg(cats, series, { aria: `Minute window of the only first-half goal in ${row.label}` })}
    </div>`;
  }

  function renderQuietLeagueChips() {
    const row = $("#quietLeagues");
    if (!row) return;
    row.innerHTML = "";
    const board = state.quiet;
    if (!board) return;
    const mk = (slug, label, n, title) => {
      const btn = document.createElement("button");
      btn.type = "button";
      const active = (state.quietLeague || null) === (slug || null);
      btn.className = "chiclet" + (active ? " on" : "") + (!n && !active ? " dim" : "");
      btn.disabled = !n && !active;
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.dataset.quietLeague = slug || "";
      btn.title = title;
      btn.innerHTML = `<span class="chiclet-label">${escapeHtml(label)}</span><span class="chiclet-count">${n}</span><span class="qs-count-hint">quiet</span>`;
      btn.addEventListener("click", () => {
        state.quietLeague = slug || null;
        renderQuietStart();
      });
      row.appendChild(btn);
    };
    mk(
      "",
      "ALL",
      board.all?.quiet?.n || 0,
      `${board.all?.quiet?.n || 0} archived quiet starts — not live games`
    );
    for (const l of board.leagues || []) {
      mk(
        l.slug,
        l.label,
        l.quiet?.n || 0,
        `${l.label}: ${l.quiet?.n || 0} archived quiet starts in ${l.archived} games — not live`
      );
    }
  }

  function renderQuietStart() {
    const board = state.quiet;
    const mount = $("#quietCharts");
    if (!mount || !board) return;
    if (state.quietLeague && !(board.leagues || []).some((l) => l.slug === state.quietLeague)) {
      state.quietLeague = null;
    }
    renderQuietLeagueChips();
    const row = quietSelectedRow();
    if (!row) return;
    mount.innerHTML = `${quietGoalsChartHtml(row, board)}${oneGoalChartHtml(row, board)}`;
  }

  async function refreshQuietStart(opts = {}) {
    const stamp = $("#quietStamp");
    try {
      const board = await (await fetch("/api/halftime/quiet")).json();
      state.quiet = board;
      if (stamp) {
        const a = board.all || {};
        stamp.textContent = `${a.quiet?.n || 0} quiet starts in ${a.archived || 0} archived games · updated ${new Date().toLocaleTimeString()}`;
      }
      renderQuietStart();
    } catch (err) {
      if (opts.quiet) return;
      if (stamp) stamp.textContent = "quiet-start archive unavailable";
    }
  }

  async function refreshLive() {
    try {
      // One board for both scopes: in-play rows are state "in", full-time rows are "post".
      const data = await (await fetch(`/api/live?live_only=0&days_back=${FINISHED_DAYS_BACK}`)).json();
      state.live = data;
      const when = new Date().toLocaleTimeString();
      const liveN = flatLiveMatches(null, "live").length;
      const upcomingN = flatLiveMatches(null, "upcoming").length;
      const finishedN = flatLiveMatches(null, "finished").length;
      $("#liveStamp").textContent =
        `${liveN} live · ${upcomingN} upcoming · ${finishedN} finished · updated ${when}`;
      $("#similarLiveStamp").textContent = `${liveN} live · updated ${when}`;

      const scopeFor = { liveFilter: state.liveScope || "live", similarFilter: "live" };
      for (const filterKey of ["liveFilter", "similarFilter"]) {
        state[filterKey] = pruneLeagueFilter(state[filterKey], scopeFor[filterKey]);
      }

      const all = flatLiveMatches(null, "all");
      syncSelectedLive(all, "selectedLive", hidePitchPanel);
      syncSelectedLive(all, "selectedSimilarLive", () => {
        if (state.similarTimer) clearInterval(state.similarTimer);
      });

      renderLiveTabChiclets({ soft: true });
      renderSimilarTabChiclets({ soft: true });
      refreshChicletLineups();

      if (state.selectedLive) {
        const m = state.selectedLive;
        $("#pitchTitle").textContent = `${m.home} ${m.home_score}–${m.away_score} ${m.away} · ${matchClockLabel(m)}`;
      }

      if (state.selectedSimilarLive && !state.selectedId) {
        // keep live similar fresh when board refreshes
        refreshSimilarLive();
      }
    } catch (err) {
      $("#liveStamp").textContent = "live feed error";
      $("#similarLiveStamp").textContent = "live feed error";
    }
  }

  async function boot() {
    state.chicletOrder = loadChicletOrder();
    state.collapsed = loadCollapsed();
    state.liveScope = loadLiveScope();
    $("#pitchClose")?.addEventListener("click", closePitchPanel);
    $("#pitchCloseBottom")?.addEventListener("click", closePitchPanel);
    bindLast5MiniTaps();
    const meta = await (await fetch("/api/meta")).json();
    state.meta = meta;
    $("#seasonLabel").textContent = `${meta.season} · ${meta.match_count} matches · ${meta.history_count} history`;
    const data = await (await fetch("/api/matches")).json();
    state.matches = data.matches || [];
    renderMatches();

    document.querySelectorAll(".tab").forEach((tab) => {
      tab.addEventListener("click", () => switchTab(tab.dataset.tab));
    });
    $("#matchFilter").addEventListener("input", renderMatches);
    $("#cutMinute").addEventListener("change", () => {
      if (state.selectedId) selectMatch(state.selectedId, false);
    });
    document.querySelectorAll(".scope-btn").forEach((b) => {
      b.addEventListener("click", () => setLiveScope(b.dataset.scope));
    });
    $("#collapseAll")?.addEventListener("click", () => {
      const ids = flatLiveMatches(state.liveFilter, state.liveScope).map((m) => m.event_id);
      setAllCollapsed(ids, true);
    });
    $("#expandAll")?.addEventListener("click", () => {
      const ids = flatLiveMatches(state.liveFilter, state.liveScope).map((m) => m.event_id);
      setAllCollapsed(ids, false);
    });
    const similarGroupIds = () => {
      const rows = flatLiveMatches(state.similarFilter);
      const slugs = new Set(rows.map((m) => m.league_slug).filter(Boolean));
      return [
        ...rows.map((m) => m.event_id),
        ...[...slugs].map((slug) => `group:league:${slug}`),
      ];
    };
    $("#similarCollapseAll")?.addEventListener("click", () => setAllCollapsed(similarGroupIds(), true));
    $("#similarExpandAll")?.addEventListener("click", () => setAllCollapsed(similarGroupIds(), false));
    document.querySelectorAll(".ht-scope-btn").forEach((b) => {
      b.addEventListener("click", () => setHtScope(b.dataset.htscope));
    });
    $("#htBackfill")?.addEventListener("click", triggerHtBackfill);

    refreshClinical();
    refreshStandings();
    state.clinicalTimer = setInterval(() => {
      if (!document.hidden) {
        refreshClinical();
        refreshStandings();
      }
    }, CLINICAL_POLL_MS);
    refreshNogoal();
    state.nogoalTimer = setInterval(() => {
      if (!document.hidden) refreshNogoal();
    }, NOGOAL_POLL_MS);
    refreshQuietStart();
    state.quietTimer = setInterval(() => {
      if (!document.hidden) refreshQuietStart({ quiet: true });
    }, QUIET_POLL_MS);
    await refreshLive();
    state.liveTimer = setInterval(() => {
      if (document.hidden) return;
      refreshLive();
    }, LIVE_POLL_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) refreshLive();
    });
    ensureLiveTicker();
  }

  boot();
})();
