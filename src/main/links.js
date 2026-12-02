'use strict';
// Twitch links given to the app: `"Twitch Desktop" https://www.twitch.tv/somebody` plays that channel, and a
// /videos/<id> link plays that VOD (a ?t=1h2m3s start time is kept). Starting the app a second time with a link
// hands it to the copy that is already running. Anything else on the command line is ignored.
const { shell } = require('electron');
const twitch = require('./twitch');

// First path segments on twitch.tv that are pages, not channels.
const PAGES = new Set([
  'directory', 'videos', 'settings', 'subscriptions', 'inventory', 'drops', 'wallet', 'search', 'downloads', 'jobs',
  'turbo', 'login', 'logout', 'signup', 'popout', 'moderator', 'embed', 'friends', 'payments', 'prime', 'store',
  'bits', 'team', 'collections', 'event', 'events', 'privacy', 'legal', 'user', 'broadcast', 'activate', 'products',
  'partner', 'redeem', 'gift', 'checkout', 'dashboard', 'creatorcamp', 'annual', 'subs', 'home', 'browse', 'clips',
  'safety', 'security',
]);
// Added to twitch.tv links the app itself opens in the browser, so a browser extension that sends Twitch links to
// this app can tell them apart and leave them alone.
const FROM_APP = 'from=twitch-desktop';

// { kind: 'live', login } | { kind: 'vod', id, at } | { kind: 'home' } | null
function parse(raw) {
  let url;
  try { url = new URL(String(raw)); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || !/^((www|m|go)\.)?twitch\.tv$/i.test(url.hostname)) return null;
  const parts = url.pathname.split('/').filter(Boolean);
  if (!parts.length) return { kind: 'home' };
  const first = parts[0].toLowerCase();
  const vod = first === 'videos' ? parts[1] : parts[1] === 'v' ? parts[2] : null;
  if (vod && /^\d{1,20}$/.test(vod)) {
    return { kind: 'vod', id: vod, at: twitch.parseVodDuration(url.searchParams.get('t')) / 1000 || undefined };
  }
  if (first === 'directory' && parts[1] === 'following') return { kind: 'home' };
  if (parts.length === 1 && /^[a-z0-9_]{3,25}$/.test(first) && !PAGES.has(first)) return { kind: 'live', login: first };
  return null;
}

function fromArgs(argv) {
  for (const a of argv || []) {
    const link = /^https?:\/\//i.test(a) ? parse(a) : null;
    if (link) return link;
  }
  return null;
}

// What the player needs to show a channel that is not on the board (not followed, or not known to be live).
// Signed out there is nothing to look up, and the stream plays with just its name.
async function liveMeta(login) {
  const meta = { kind: 'live', login, display: login, link: `https://www.twitch.tv/${login}` };
  try {
    const [[u], [s]] = await Promise.all([twitch.helix('/users', [['login', login]]), twitch.helix('/streams', [['user_login', login]])]);
    if (u) Object.assign(meta, { display: u.display_name, avatar: u.profile_image_url });
    if (s) {
      Object.assign(meta, {
        title: s.title, game: s.game_name, startedAt: Date.parse(s.started_at) || null,
        thumb: s.thumbnail_url ? s.thumbnail_url.replace('{width}', '440').replace('{height}', '248') : null,
        sub: [s.game_name, s.viewer_count != null ? `${s.viewer_count.toLocaleString()} watching` : ''].filter(Boolean).join(' · '),
      });
    } else meta.sub = 'Offline';
  } catch { /* signed out, or Twitch did not answer */ }
  return meta;
}

async function vodMeta(id, at) {
  const [v] = await twitch.helix('/videos', [['id', id]]);
  if (!v) throw new Error(`Twitch has no video ${id}`);
  const login = String(v.user_login).toLowerCase();
  const [u] = await twitch.helix('/users', [['login', login]]).catch(() => []);
  return {
    kind: 'vod', id: v.id, dur: twitch.parseVodDuration(v.duration) / 1000, login, display: v.user_name, avatar: u ? u.profile_image_url : null,
    title: v.title, link: v.url, at,
    thumb: v.thumbnail_url && !/_404\//.test(v.thumbnail_url) ? v.thumbnail_url.replace('%{width}', '320').replace('%{height}', '180') : null,
  };
}

// Open a link in the browser. Channel and VOD links get the FROM_APP mark.
function openInBrowser(url) {
  if (!/^https?:\/\//i.test(url)) return;
  const link = parse(url);
  if (link && link.kind !== 'home' && !url.includes(FROM_APP)) {
    const [base, hash = ''] = url.split('#');
    url = `${base}${base.includes('?') ? '&' : '?'}${FROM_APP}${hash ? `#${hash}` : ''}`;
  }
  shell.openExternal(url);
}

module.exports = { parse, fromArgs, liveMeta, vodMeta, openInBrowser, FROM_APP };
