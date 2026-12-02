'use strict';
// OpenRouter, used for three things, each off unless turned on in Settings with the user's own OpenRouter key: the
// live chat recap ("What's going on?") in the player's chat panel, telling when a heart channel that has just
// gone live is past its "starting soon" screen (hearts.js), and choosing the Discover suggestions (discover.js).
const config = require('./config');
const log = require('./log');

const ENDPOINT = 'https://openrouter.ai/api/v1/chat/completions';
let warnedNoKey = false;

function enabled() {
  return config.get().settings.chatRecap === true && !!config.openrouter().key;
}

async function chat(messages, { maxTokens = 400, temperature = 0.3, timeoutMs = 45000 } = {}) {
  const { key, model } = config.openrouter();
  if (!key) {
    if (!warnedNoKey) { warnedNoKey = true; log.warn('ai', 'no OpenRouter key in Settings: AI features disabled'); }
    return null;
  }
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    // DeepSeek V4 is a reasoning model; turn thinking off so short replies are not eaten by reasoning tokens.
    const body = { model, messages, max_tokens: maxTokens, temperature, reasoning: { enabled: false } };
    const res = await fetch(ENDPOINT, {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', 'X-Title': 'Twitch Desktop' },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      log.error('ai', `OpenRouter ${res.status}: ${text.slice(0, 300)}`);
      return null;
    }
    const data = await res.json();
    const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    return typeof content === 'string' ? content.trim() : null;
  } catch (e) {
    log.error('ai', `request failed: ${e.message}`);
    return null;
  } finally {
    clearTimeout(t);
  }
}

const SYSTEM = 'You write terse, useful text for a Twitch desktop app. Never use markdown, emoji, or preamble. British English.';

// What a stream's chat was on about over the last few minutes. `messages` are [{ name, text }] oldest first;
// `previous` is the last recap, for continuity.
async function summarizeChat({ streamer, title, game, minutes, messages, previous }) {
  if (!enabled()) return null;
  const lines = messages.slice(-400).map((m) => `${m.name}: ${String(m.text).slice(0, 160)}`).join('\n');
  const prompt = `You are catching someone up on a Twitch stream's live chat. Below is everything chat said in the last ${minutes} minutes.\n\nStreamer: ${streamer}\nStream title: ${title || 'unknown'}\nCategory: ${game || 'unknown'}\n${previous ? `Your previous recap: ${previous}\n` : ''}\nChat:\n${lines}\n\nIn one short sentence (max 20 words), say what chat has been talking about or reacting to: the topic, a moment that set them off, a running joke, the mood. Be concrete. Emote names like KEKW, LUL, OMEGALUL, Pog, monkaS, Sadge tell you the reaction (laughing, hype, tension, sad). Do not list usernames unless one person is the story. Do not repeat the previous recap unless it is still going on. Reply with the sentence only.`;
  const out = await chat([{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }], { maxTokens: 120, temperature: 0.4, timeoutMs: 30000 });
  return out ? out.replace(/^["']+|["']+$/g, '').split('\n')[0].trim() : null;
}

const introEnabled = () => config.get().settings.heartAiIntro === true && !!config.openrouter().key;

// Is this frame of a stream that has just gone live still a placeholder ("starting soon", a countdown, an intro
// loop)? `image` is a data: URL of Twitch's preview picture. true / false, or null when the model gave no usable
// answer (no key, an error, a model that cannot read images).
async function isIntroScreen({ streamer, title, image }) {
  if (!introEnabled()) return null;
  const prompt = `This is a frame from ${streamer}'s Twitch stream, which went live a few minutes ago${title ? ` (title: ${String(title).slice(0, 140)})` : ''}. Streamers often open with a placeholder before they appear: a "starting soon" or "stream starting" card, a countdown, a looping animation or artwork with no gameplay and nobody on camera.\n\nReply with one word: WAITING if this frame is such a placeholder, STARTED if the stream proper is under way (a person on camera, gameplay, a desktop or anything else that is actual content).`;
  const out = await chat([{ role: 'user', content: [{ type: 'text', text: prompt }, { type: 'image_url', image_url: { url: image } }] }], { maxTokens: 10, temperature: 0, timeoutMs: 30000 });
  if (!out) return null;
  const waiting = /waiting/i.test(out), started = /started/i.test(out);
  return waiting === started ? null : waiting;
}

const suggestEnabled = () => config.get().settings.discoverAi === true && !!config.openrouter().key;

// Discover > For you: choose among live streams (already narrowed to the categories this person watches) the ones
// they are most likely to enjoy. Gives [{ login, why }], or null when the model gave nothing usable.
async function suggest({ games, watched, candidates, count }) {
  if (!suggestEnabled()) return null;
  const clip = (s, n) => String(s || '').replace(/\s+/g, ' ').slice(0, n);
  const taste = watched.map((c) => `${c.name} | ${c.game || '?'}${c.hours ? ` | ${c.hours}h watched this month` : ''}${c.title ? ` | "${clip(c.title, 80)}"` : ''}`).join('\n');
  const list = candidates.map((c) => `${c.login} | ${c.game} | ${c.viewers} viewers | "${clip(c.title, 90)}"${c.tags.length ? ` | ${c.tags.join(', ')}` : ''}`).join('\n');
  const prompt = `Someone uses a Twitch app and wants to find new channels. Here is what they watch.\n\nCategories (share of their interest): ${games.map((g) => `${g.name} ${g.share}%`).join(', ')}\n\nChannels they follow and watch most (name | category | recent title):\n${taste}\n\nThese channels are live right now and they do not follow them (login | category | viewers | title | tags):\n${list}\n\nChoose the ${count} they are most likely to enjoy. Go by what the titles and tags say about the content and its tone, not just by size: a smaller stream that fits well beats a huge one that only shares a category. Spread the picks over their categories roughly in line with their interest. Skip reruns, 24/7 channels, gambling and giveaway bait.\n\nReply with a JSON array only, best first: [{"login":"<login exactly as listed>","why":"<one plain sentence, max 14 words, on why it fits them>"}]`;
  const out = await chat([{ role: 'system', content: SYSTEM }, { role: 'user', content: prompt }], { maxTokens: 1400, temperature: 0.4, timeoutMs: 60000 });
  if (!out) return null;
  const a = out.indexOf('['), b = out.lastIndexOf(']');
  if (a < 0 || b <= a) return null;
  try {
    const rows = JSON.parse(out.slice(a, b + 1));
    const seen = new Set();
    return rows
      .filter((r) => r && typeof r.login === 'string' && !seen.has(r.login.toLowerCase()) && seen.add(r.login.toLowerCase()))
      .map((r) => ({ login: r.login.toLowerCase(), why: clip(r.why, 140) }))
      .slice(0, count);
  } catch (e) {
    log.warn('ai', `suggestions were not valid JSON: ${e.message}`);
    return null;
  }
}

module.exports = { enabled, summarizeChat, introEnabled, isIntroScreen, suggestEnabled, suggest };
