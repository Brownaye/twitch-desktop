'use strict';
// Discover: live channels you do not follow yet. "For you" looks at the categories you watch and follow most, takes
// the biggest live streams in them and (optionally, with an OpenRouter key) lets an AI model choose among those.
// "Top live" is Twitch's own list of live streams by viewer count, for everything or one category.
// Nothing here follows anyone on Twitch: the API has no way to. Following adds the channel to this app.
const { app } = require('electron');
const config = require('./config');
const store = require('./store');
const twitch = require('./twitch');
const ai = require('./ai');
const log = require('./log');

const SUGGEST_EVERY = 10 * 60e3;
const GAMES_EVERY = 30 * 60e3;
const PROFILE_DAYS = 30;
const GAMES_USED = 8;       // how many of your categories are searched
const PER_GAME = 40;        // live streams fetched per category
const PICKS = 12;

const LANGS = ['en', 'de', 'fr', 'es', 'ru', 'ja', 'ko', 'pt', 'it', 'sv', 'no', 'da', 'nl', 'pl', 'fi'];

let suggestCache = null; // { at, lang, result }
let gamesCache = null;   // { at, top }

// The language streams are limited to: the setting ('' = any), or until one is chosen, the system's.
function lang() {
  const s = config.get().settings.discoverLang;
  if (typeof s === 'string') return LANGS.includes(s) ? s : '';
  const sys = String(app.getLocale() || '').slice(0, 2).toLowerCase();
  return LANGS.includes(sys) ? sys : '';
}

const hidden = () => new Set(Array.isArray(config.get().settings.discoverHidden) ? config.get().settings.discoverHidden : []);

// A Helix stream as the window draws it (the same shape as a live channel on the board).
function row(s, users) {
  const login = String(s.user_login).toLowerCase();
  const u = users.get(s.user_id) || {};
  return {
    login, id: s.user_id, display: s.user_name || login, avatar: u.profile_image_url || null, url: `https://www.twitch.tv/${login}`, live: true,
    title: s.title, game: s.game_name, gameId: s.game_id, viewers: s.viewer_count, startedAt: s.started_at,
    thumb: twitch.thumb(s.thumbnail_url), tags: s.tags || [], language: s.language, mature: !!s.is_mature,
  };
}

// /streams has no avatars: one /users call per hundred streams.
async function usersFor(streams) {
  const out = new Map();
  for (const group of twitch.chunk([...new Set(streams.map((s) => s.user_id))], 100)) {
    const users = await twitch.helix('/users', group.map((id) => ['id', id])).catch(() => []);
    for (const u of users) out.set(u.id, u);
  }
  return out;
}

// ---------- Top live ----------
async function top({ gameId = '', after = '' } = {}) {
  const l = lang();
  const params = [['first', '40'], ...(l ? [['language', l]] : []), ...(gameId ? [['game_id', String(gameId)]] : []), ...(after ? [['after', String(after)]] : [])];
  const res = await twitch.helixRaw('/streams', params);
  const streams = Array.isArray(res.data) ? res.data : [];
  const users = await usersFor(streams);
  return { streams: streams.map((s) => row(s, users)), cursor: (res.pagination && res.pagination.cursor) || null, lang: l };
}

// The categories offered as filters: yours first, then Twitch's biggest right now.
async function games() {
  if (!gamesCache || Date.now() - gamesCache.at > GAMES_EVERY) {
    const rows = await twitch.helix('/games/top', [['first', '30']]);
    gamesCache = { at: Date.now(), top: rows.map((g) => ({ id: g.id, name: g.name })) };
  }
  const mine = await myGames(profile()).catch(() => []);
  const seen = new Set(mine.map((g) => g.id));
  return { mine: mine.map(({ id, name }) => ({ id, name })), top: gamesCache.top.filter((g) => !seen.has(g.id)) };
}

// ---------- For you ----------
// What you seem to like: every followed channel counts once, favourites and hearts more, and time actually
// watched in the last month most of all. Each channel's weight goes to the category it streams.
function profile() {
  const cfg = config.get();
  const state = store.get().twitch || {};
  const days = (store.get().stats || {}).days || {};
  const cutoff = new Date(Date.now() - PROFILE_DAYS * 864e5).toISOString().slice(0, 10);
  const watched = {};
  for (const [day, per] of Object.entries(days)) {
    if (day < cutoff) continue;
    for (const [login, sec] of Object.entries(per)) watched[login] = (watched[login] || 0) + sec;
  }
  const fav = new Set(cfg.favourites), heart = new Set(cfg.hearts);
  const gamesByName = new Map(); // name -> { name, id, weight, from: [display] }
  const tags = new Map();
  const channels = [];
  for (const login of cfg.channels) {
    const live = (state.live || {})[login], info = (state.channels || {})[login], last = (state.last || {})[login];
    const game = (live && live.game) || (info && info.game) || (last && last.game) || '';
    const hours = (watched[login] || 0) / 3600;
    const weight = 1 + (fav.has(login) ? 2 : 0) + (heart.has(login) ? 2 : 0) + Math.min(20, hours * 2);
    const display = ((state.users || {})[login] || {}).display || login;
    channels.push({ login, display, game, title: (live && live.title) || (info && info.title) || '', hours, weight });
    if (game) {
      const g = gamesByName.get(game) || { name: game, id: null, weight: 0, from: [] };
      g.weight += weight;
      g.from.push({ display, weight });
      if (live && live.gameId) g.id = live.gameId;
      gamesByName.set(game, g);
    }
    for (const t of (live && live.tags) || []) tags.set(t.toLowerCase(), (tags.get(t.toLowerCase()) || 0) + weight);
  }
  const top = [...gamesByName.values()].sort((a, b) => b.weight - a.weight).slice(0, GAMES_USED);
  for (const g of top) g.from = g.from.sort((a, b) => b.weight - a.weight).slice(0, 3).map((x) => x.display);
  channels.sort((a, b) => b.weight - a.weight);
  return { games: top, tags, channels };
}

// Fills in the Twitch ids of the profile's categories (the board only knows them for channels that are live).
async function myGames(p) {
  const missing = p.games.filter((g) => !g.id);
  if (missing.length) {
    const found = await twitch.helix('/games', missing.map((g) => ['name', g.name]));
    for (const g of missing) g.id = (found.find((f) => f.name.toLowerCase() === g.name.toLowerCase()) || {}).id || null;
  }
  return p.games.filter((g) => g.id);
}

async function suggest({ refresh = false } = {}) {
  const l = lang();
  const useAi = ai.suggestEnabled();
  if (!refresh && suggestCache && suggestCache.lang === l && suggestCache.ai === useAi && Date.now() - suggestCache.at < SUGGEST_EVERY) {
    const skip = new Set([...config.get().channels, ...hidden()]);
    return { ...suggestCache.result, picks: suggestCache.result.picks.filter((c) => !skip.has(c.login)) };
  }
  const p = profile();
  const mine = await myGames(p);
  if (!mine.length) return { picks: [], basis: [], ai: false, lang: l, empty: 'Follow a few channels first: suggestions come from the categories they stream.' };

  const skip = new Set([...config.get().channels, ...hidden()]);
  const lists = await Promise.all(mine.map((g) => twitch.helix('/streams', [['game_id', g.id], ['first', String(PER_GAME)], ...(l ? [['language', l]] : [])]).catch(() => [])));
  const total = mine.reduce((a, g) => a + g.weight, 0) || 1;
  const seen = new Set();
  let cands = [];
  mine.forEach((g, i) => {
    for (const s of lists[i]) {
      const login = String(s.user_login).toLowerCase();
      if (skip.has(login) || seen.has(login)) continue;
      seen.add(login);
      const overlap = (s.tags || []).reduce((a, t) => a + (p.tags.has(t.toLowerCase()) ? 1 : 0), 0);
      // Your share of this category, a nudge for shared tags, and size counted gently so it is not only the giants.
      cands.push({ s, g, score: (g.weight / total) * (1 + 0.25 * Math.min(4, overlap)) * Math.log10((s.viewer_count || 0) + 10) });
    }
  });
  cands.sort((a, b) => b.score - a.score);
  // At most a dozen per category go forward, so one big category cannot crowd the rest out.
  const perGame = {};
  cands = cands.filter((c) => (perGame[c.g.id] = (perGame[c.g.id] || 0) + 1) <= 12).slice(0, 60);

  let chosen = null;
  if (useAi && cands.length) {
    const picks = await ai.suggest({
      games: mine.map((g) => ({ name: g.name, share: Math.round((g.weight / total) * 100) })),
      watched: p.channels.slice(0, 15).map((c) => ({ name: c.display, game: c.game, title: c.title, hours: Math.round(c.hours) })),
      candidates: cands.map((c) => ({ login: String(c.s.user_login).toLowerCase(), name: c.s.user_name, game: c.s.game_name, title: c.s.title, viewers: c.s.viewer_count, tags: (c.s.tags || []).slice(0, 6) })),
      count: PICKS,
    });
    if (picks && picks.length) {
      const by = new Map(cands.map((c) => [String(c.s.user_login).toLowerCase(), c]));
      chosen = picks.filter((x) => by.has(x.login)).map((x) => ({ ...by.get(x.login), why: x.why }));
    } else log.warn('discover', 'the AI gave no usable picks, using the plain ranking');
  }
  const viaAi = !!(chosen && chosen.length);
  if (!viaAi) {
    // No AI: the best few of each category, in turn.
    const count = {};
    chosen = cands.filter((c) => (count[c.g.id] = (count[c.g.id] || 0) + 1) <= 3).slice(0, PICKS)
      .map((c) => ({ ...c, why: `Streams ${c.g.name}, like ${c.g.from.slice(0, 2).join(' and ')}` }));
  }
  const users = await usersFor(chosen.map((c) => c.s));
  const result = { picks: chosen.map((c) => ({ ...row(c.s, users), why: c.why })), basis: mine.slice(0, 5).map((g) => g.name), ai: viaAi, lang: l };
  suggestCache = { at: Date.now(), lang: l, ai: useAi, result };
  log.info('discover', `${result.picks.length} suggestion(s) from ${mine.length} categor${mine.length === 1 ? 'y' : 'ies'}${viaAi ? ' (chosen by AI)' : ''}`);
  return result;
}

// "Not interested": never suggested again.
function hide(login) {
  config.update((c) => { c.settings.discoverHidden = [...hidden(), login].slice(-500); });
  return true;
}

const reset = () => { suggestCache = null; };

module.exports = { top, games, suggest, hide, lang, reset, LANGS };
