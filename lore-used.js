/**
 * Lore used (2.4.0): remembers which lorebook entries went into the prompt for each reply.
 *
 * SillyTavern scans World Info once per generation, before the reply exists, and announces the
 * entries it put in (WORLD_INFO_ACTIVATED, skipped on dry runs). The list is held until the reply
 * arrives (MESSAGE_RECEIVED) and then saved with it, in message.extra.lore_used, and in the
 * matching swipe's extra too: SillyTavern copies extra into swipe_info before MESSAGE_RECEIVED and
 * copies it back when you swipe, so each swipe keeps its own list.
 *
 * Background generations (quiet prompts: trackers, summaries, other extensions) scan World Info
 * as well; their activations are ignored. Older messages have no record.
 *
 * Saved shape: [{ world, uid, title, constant, why? }], in prompt order, without duplicates.
 * 2.5.0, why (what brought the entry in, worked out here; SillyTavern doesn't say):
 *   { key: 'bridge' }              a keyword found in the recent messages (and { also: 'toll' } for a secondary key)
 *   { by: 'Himinbjörg' }           found in another entry's text that went in (recursion)
 *   absent                         always on (constant), or none of its keys could be found again
 * Other extensions (Yggdrasil draws the chips) read it from the message, or call
 * window.Lorekeeper.loreUsed(messageId). Listen for 'lorekeeper:lore-used' on document to
 * know when a message's list was written ({ detail: { id } }).
 */

import { world_info_depth, world_info_include_names, world_info_case_sensitive, world_info_match_whole_words } from '../../../world-info.js';

const ctx = () => SillyTavern.getContext();
const LOG = '[Lorekeeper]';

let pending = null;      // entries from the last real (not background) generation
let collecting = false;  // the next World Info scan belongs to that generation
let armed = false;       // a real generation started and its reply hasn't been saved yet

function titleOf(e) {
    const t = String(e?.comment ?? '').trim();
    if (t) return t;
    const k = Array.isArray(e?.key) ? e.key.find(x => String(x).trim()) : '';
    return k ? String(k).trim() : `Entry ${e?.uid ?? '?'}`;
}

// ---- 2.5.0: which keyword brought an entry in (the same matching SillyTavern does: regex keys, case, whole words)
function regexOf(k) {
    const m = /^\/(.+)\/([a-z]*)$/s.exec(String(k).trim());
    if (!m) return null;
    try { return new RegExp(m[1], m[2]); } catch { return null; }
}
const escapeRe = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The text that matched (a regex key shows what it found), or null. */
function matches(hay, key, e) {
    const re = regexOf(key);
    if (re) { const m = re.exec(hay); return m ? (m[0] || String(key)) : null; }
    const cs = e.caseSensitive ?? world_info_case_sensitive;
    const h = cs ? hay : hay.toLowerCase(), k = (cs ? String(key) : String(key).toLowerCase()).trim();
    if (!k) return false;
    if (!(e.matchWholeWords ?? world_info_match_whole_words) || /\s/.test(k)) return h.includes(k) ? String(key).trim() : null;
    return new RegExp(`(?:^|\\W)(${escapeRe(k)})(?:$|\\W)`).test(h) ? String(key).trim() : null;
}
/** The recent chat as World Info scans it (the last <depth> messages, with names if set). */
function chatText(depth) {
    const chat = ctx().chat || [];
    const msgs = chat.filter(m => m && !m.is_system).slice(-Math.max(1, depth));
    return msgs.map(m => (world_info_include_names ? `${m.name}: ` : '') + String(m.mes ?? '')).join('\n');
}
function whyOf(e, others) {
    if (e.constant) return null;
    const keys = (e.key || []).filter(k => String(k).trim());
    const depth = Number.isFinite(Number(e.scanDepth)) && e.scanDepth !== null ? Number(e.scanDepth) : world_info_depth;
    const hay = chatText(depth);
    const first = (list, text) => { for (const k of list) { const m = matches(text, k, e); if (m) return m; } return null; };
    const second = text => (e.selective && e.keysecondary?.length) ? first(e.keysecondary.filter(k => String(k).trim()), text) : null;
    const key = first(keys, hay);
    if (key) { const also = second(hay); return also ? { key, also } : { key }; }
    // recursion: a key found in another entry's text that went in
    for (const o of others) {
        if (o === e || !o?.content) continue;
        const k = first(keys, o.content);
        if (k) return { key: k, by: titleOf(o) };
    }
    return null;
}

function toList(entries) {
    const out = [], seen = new Set();
    for (const e of entries || []) {
        if (!e || e.world == null || e.uid == null) continue;
        const id = `${e.world}\u0000${e.uid}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const item = { world: String(e.world), uid: Number(e.uid), title: titleOf(e), constant: !!e.constant };
        try { const why = whyOf(e, entries); if (why) item.why = why; } catch { /* the list matters more than the reason */ }
        out.push(item);
    }
    return out;
}

function merge(a, b) {
    const out = [...(a || [])], seen = new Set(out.map(x => `${x.world}\u0000${x.uid}`));
    for (const x of b || []) { const id = `${x.world}\u0000${x.uid}`; if (!seen.has(id)) { seen.add(id); out.push(x); } }
    return out;
}

function write(id, type) {
    const c = ctx();
    const m = c.chat?.[id];
    if (!m || m.is_user || m.is_system) return;
    const list = type === 'continue' ? merge(m.extra?.lore_used, pending) : pending;
    m.extra ??= {};
    m.extra.lore_used = list;
    const si = m.swipe_info?.[m.swipe_id ?? 0];
    if (si && typeof si === 'object') { si.extra ??= {}; si.extra.lore_used = structuredClone(list); }
    c.saveChat?.();
    document.dispatchEvent(new CustomEvent('lorekeeper:lore-used', { detail: { id } }));
}

/** The lore list saved with a message (null when none was recorded). */
export function loreUsed(id) {
    const list = ctx().chat?.[Number(id)]?.extra?.lore_used;
    return Array.isArray(list) ? list : null;
}

export function initLoreUsed({ settings }) {
    const c = ctx(), ev = c.eventTypes, on = (name, fn) => ev?.[name] && c.eventSource.on(ev[name], fn);
    on('GENERATION_STARTED', (type, _params, dryRun) => {
        if (dryRun) return;              // token counting and prompt previews: not a real generation
        // a background generation (a tracker or summary, often started from another extension's
        // MESSAGE_RECEIVED handler) must not touch the reply's list, only skip its own scan
        if (type === 'quiet') { collecting = false; return; }
        pending = null;
        collecting = true;
        armed = true;
    });
    on('WORLD_INFO_ACTIVATED', entries => {
        if (!collecting || settings().recordLoreUsed === false) return;
        collecting = false;
        pending = toList(entries);
    });
    on('MESSAGE_RECEIVED', (id, type) => {
        if (!armed || settings().recordLoreUsed === false) return;
        if (type === 'impersonate' || type === 'first_message' || type === 'extension') return;
        armed = false;
        collecting = false;
        // a generation that activated nothing still says so (an empty list), so the reply shows no stale chips
        if (pending === null) pending = [];
        try { write(Number(id), type); } catch (err) { console.warn(LOG, 'Could not save the lore used', err); }
        pending = null;
    });
    on('CHAT_CHANGED', () => { pending = null; collecting = false; armed = false; });
}
