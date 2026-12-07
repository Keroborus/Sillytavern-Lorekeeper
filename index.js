/**
 * Lorekeeper — a lorebook workspace, Lore Sets, bulk delete and a recycle bin
 * for SillyTavern. (Formerly LoreBin. The recycle bin still lives in the
 * 'SillyTavern-LoreBin' browser database so nothing is lost.)
 *
 * How the recycle bin works:
 *   Every lorebook save (/api/worldinfo/edit) and delete (/api/worldinfo/delete)
 *   passes through a thin fetch wrapper. Before the request goes out we know the
 *   book's previous contents, so after it succeeds we can tell exactly which
 *   entries disappeared — no matter which UI removed them (native editor,
 *   WorldInfoDrawer, other extensions, slash commands). Those entries are copied
 *   into IndexedDB (via SillyTavern's bundled localforage) and can be restored.
 *
 *   Requests are always forwarded unchanged; if anything in LoreBin fails, the
 *   save still happens.
 */

import { saveSettings as saveAllSettingsNow } from '../../../../script.js';
import { deleteWorldInfo, selected_world_info, world_info, worldInfoCache } from '../../../world-info.js';
import { initLoreSets, openLoreSets, onBookRenamed, getLoreSetsApi } from './lore-sets.js';
import { initWorkspace, openWorkspace, noteBookSaved, noteBookDeleted, isWorkspaceOpen, _workspaceState } from './workspace.js';
import { initLoreUsed, loreUsed } from './lore-used.js';

const MODULE = 'Lorekeeper';
const OLD_MODULE = 'LoreBin';
const LOG = '[Lorekeeper]';
const NAME = 'Lorekeeper';
/** True when the old LoreBin extension is still switched on: it then owns the recycle bin and Lorekeeper stays out of its way. */
const LOREBIN_RUNNING = !!window.LoreBin;
const MOVE_WINDOW_MS = 15000;

const DEFAULT_SETTINGS = Object.freeze({
    retentionDays: 30,
    maxBatches: 300,
    toastOnOtherDeletes: true,
    toastSeconds: 12,
    worldInfoButton: true,
    recordLoreUsed: true,
});

const ctx = () => SillyTavern.getContext();

/** @type {typeof DEFAULT_SETTINGS} */
let settings = { ...DEFAULT_SETTINGS };

const store = window.localforage.createInstance({ name: 'SillyTavern-LoreBin', storeName: 'recycle_bin' });
/** small per-batch summaries, so listing the bin never has to read every deleted entry */
const metaStore = window.localforage.createInstance({ name: 'SillyTavern-LoreBin', storeName: 'recycle_meta' });
/** misc cached data (entry counts per book) */
const cacheStore = window.localforage.createInstance({ name: 'SillyTavern-LoreBin', storeName: 'cache' });

/** book name -> entry count. Kept current from every save LoreBin sees, persisted between sessions. */
const entryCounts = new Map();
let countsSaveTimer = null;
function setEntryCount(name, count) {
    if (count === null) entryCounts.delete(name); else entryCounts.set(name, count);
    clearTimeout(countsSaveTimer);
    countsSaveTimer = setTimeout(() => {
        cacheStore.setItem('entryCounts', Object.fromEntries(entryCounts)).catch(() => {});
    }, 1500);
}

/** name -> JSON string of the book as last saved by this tab (avoids re-fetching on every keystroke save) */
const lastKnown = new Map();
/** entries recently added anywhere: used to recognise moves and renames, which are not real deletions */
let recentAdds = [];
/** books LoreBin itself is deleting from, so batches can be labelled */
const ownDeletes = new Set();
/** link snapshots taken by LoreBin before it deletes a book (the host clears some links first) */
const pendingLinks = new Map();
/** when set, recordBatch collects ids here instead of showing one toast per deletion */
let batchCollector = null;

// ───────────────────────────── helpers ─────────────────────────────

function escapeHtml(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
}

function entrySig(e) {
    return JSON.stringify([e?.key ?? [], e?.keysecondary ?? [], e?.comment ?? '', e?.content ?? '']);
}

function entryTitle(e) {
    const t = (e?.comment || '').trim();
    if (t) return t;
    const keys = Array.isArray(e?.key) ? e.key.filter(Boolean) : [];
    if (keys.length) return keys.join(', ');
    const c = (e?.content || '').trim();
    return c ? c.slice(0, 60) + (c.length > 60 ? '…' : '') : `(untitled #${e?.uid})`;
}

function plural(n, one, many) {
    return `${n} ${n === 1 ? one : many}`;
}

function freeUid(data) {
    for (let uid = 0; uid < 1_000_000; uid++) {
        if (!(uid in data.entries)) return uid;
    }
    return null;
}

function removeOriginalData(data, uid) {
    if (data.originalData && Array.isArray(data.originalData.entries)) {
        const i = data.originalData.entries.findIndex(x => String(x.uid) === String(uid));
        if (i >= 0) data.originalData.entries.splice(i, 1);
    }
}

function formatTime(ts) {
    const d = new Date(ts);
    const diff = Date.now() - ts;
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} min ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
    return d.toLocaleString();
}

function currentNativeBook() {
    const text = $('#world_editor_select option:selected').text();
    return text && ctx().getWorldInfoNames().includes(text) ? text : null;
}

function pruneRecentAdds() {
    const cutoff = Date.now() - MOVE_WINDOW_MS;
    recentAdds = recentAdds.filter(a => a.ts >= cutoff);
}

// ───────────────────────────── fetch interception ─────────────────────────────

const originalFetch = window.fetch.bind(window);

async function fetchBookFromServer(name) {
    const res = await originalFetch('/api/worldinfo/get', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ name }),
        cache: 'no-cache',
    });
    if (!res.ok) return null;
    return await res.json();
}

async function getPreviousVersion(name) {
    if (lastKnown.has(name)) {
        try {
            // lastKnown holds the last save request's body: { name, data }. (LoreBin 1.3 read it as the
            // book itself, so deletions after the first save in a session never reached the bin.)
            const saved = JSON.parse(lastKnown.get(name));
            const book = saved?.data?.entries ? saved.data : saved;
            if (book?.entries) return book;
        } catch { /* fall through */ }
    }
    return await fetchBookFromServer(name);
}

function urlOf(input) {
    if (typeof input === 'string') return input;
    if (input instanceof URL) return input.href;
    return input?.url ?? '';
}

if (!LOREBIN_RUNNING) window.fetch = async function lorekeeperFetch(input, init) {
    const url = urlOf(input);
    const isPost = String(init?.method ?? '').toUpperCase() === 'POST';
    if (isPost && typeof init?.body === 'string') {
        if (url.endsWith('/api/worldinfo/edit')) return interceptEdit(input, init);
        if (url.endsWith('/api/worldinfo/delete')) return interceptDelete(input, init);
    }
    if (isPost && url.endsWith('/api/worldinfo/import')) {
        lastKnown.clear();
    }
    return originalFetch(input, init);
};

async function interceptEdit(input, init) {
    let name = null;
    let next = null;
    let before = null;
    try {
        const body = JSON.parse(init.body);
        name = body?.name;
        next = body?.data;
        if (name && next?.entries) before = await getPreviousVersion(name);
    } catch (err) {
        console.warn(LOG, 'Could not read previous version; this save is not tracked.', err);
    }

    const res = await originalFetch(input, init);

    if (res.ok && name && next?.entries) {
        lastKnown.set(name, init.body);
        setEntryCount(name, Object.keys(next.entries).length);
        try { noteBookSaved(name, next); } catch (err) { console.warn(LOG, err); }
        try {
            await onBookSaved(name, before, next);
        } catch (err) {
            console.error(LOG, 'Failed to record deleted entries', err);
        }
    }
    return res;
}

async function interceptDelete(input, init) {
    let name = null;
    let before = null;
    let links = null;
    try {
        name = JSON.parse(init.body)?.name;
        if (name) {
            links = pendingLinks.get(name) ?? captureLinks(name);
            before = await fetchBookFromServer(name);
        }
    } catch (err) {
        console.warn(LOG, 'Could not snapshot book before delete.', err);
    }

    const res = await originalFetch(input, init);

    if (res.ok && name) {
        lastKnown.delete(name);
        setEntryCount(name, null);
        try { noteBookDeleted(name); } catch (err) { console.warn(LOG, err); }
        try {
            await onBookDeleted(name, before, links);
        } catch (err) {
            console.error(LOG, 'Failed to record deleted book', err);
        }
    }
    return res;
}

async function onBookSaved(name, before, after) {
    const beforeEntries = before?.entries ?? {};
    const afterEntries = after?.entries ?? {};

    const removed = Object.keys(beforeEntries).filter(uid => !(uid in afterEntries)).map(uid => beforeEntries[uid]);
    const added = Object.keys(afterEntries).filter(uid => !(uid in beforeEntries)).map(uid => afterEntries[uid]);

    const now = Date.now();
    pruneRecentAdds();
    for (const e of added) recentAdds.push({ sig: entrySig(e), book: name, ts: now });

    if (!removed.length) return;

    // Same content re-added under a new UID in this book (UID renumbering) → not a deletion.
    const addedHere = new Set(added.map(entrySig));
    // Same content just added to another book (a move: targets are saved before sources) → not a deletion.
    const addedElsewhere = new Set(recentAdds.filter(a => a.book !== name).map(a => a.sig));

    const deleted = removed.filter(e => {
        const s = entrySig(e);
        return !addedHere.has(s) && !addedElsewhere.has(s);
    });
    if (!deleted.length) return;

    await recordBatch({
        kind: 'entries',
        book: name,
        entries: deleted,
        bookMeta: stripEntries(before),
        origin: ownDeletes.has(name) ? 'lorebin' : 'other',
    });
}

async function onBookDeleted(name, before, links = null) {
    if (!before || !before.entries) return;
    const entries = Object.values(before.entries);

    // Rename = save under new name, then delete old. If every entry just appeared in one other book, skip.
    pruneRecentAdds();
    if (entries.length) {
        const sigs = entries.map(entrySig);
        const books = new Set(recentAdds.filter(a => sigs.includes(a.sig)).map(a => a.book));
        for (const other of books) {
            if (other === name) continue;
            const otherSigs = new Set(recentAdds.filter(a => a.book === other).map(a => a.sig));
            if (sigs.every(s => otherSigs.has(s))) {
                console.debug(LOG, `"${name}" looks renamed/duplicated to "${other}" — not binned.`);
                try { onBookRenamed(name, other); } catch (err) { console.warn(LOG, err); }
                recordRename(name, other).catch(err => console.warn(LOG, 'Could not record rename', err));
                return;
            }
        }
    }

    await recordBatch({
        kind: 'book',
        book: name,
        entries,
        links,
        bookMeta: stripEntries(before),
        origin: ownDeletes.has(name) ? 'lorebin' : 'other',
    });
}

function stripEntries(book) {
    if (!book) return {};
    const { entries, ...rest } = book;
    return structuredClone(rest);
}

// ───────────────────────────── link repair ─────────────────────────────
//
// Every rename LoreBin sees is written into the NEW book's metadata
// (metadata.lorebinRenamedFrom). A retired book can name its successor
// (metadata.lorebinReplacedBy). Book files are not touched when some other,
// out-of-date SillyTavern tab saves its settings — so this history survives and
// lets LoreBin repair card/set links that get reverted to old names.

async function recordRename(oldName, newName) {
    const { loadWorldInfo, saveWorldInfo } = ctx();
    const data = structuredClone(await loadWorldInfo(newName));
    if (!data?.entries) return;
    data.metadata ??= {};
    const from = new Set(data.metadata.lorebinRenamedFrom ?? []);
    if (from.has(oldName)) return;
    from.add(oldName);
    data.metadata.lorebinRenamedFrom = [...from];
    await saveWorldInfo(newName, data, true);
}

async function buildRedirects() {
    const names = new Set(ctx().getWorldInfoNames());
    const renamedTo = new Map();
    const replacedBy = new Map();
    const queue = [...names];
    const worker = async () => {
        while (queue.length) {
            const n = queue.shift();
            try {
                const meta = (await ctx().loadWorldInfo(n))?.metadata ?? {};
                for (const old of meta.lorebinRenamedFrom ?? []) renamedTo.set(old, n);
                if (meta.lorebinReplacedBy) replacedBy.set(n, meta.lorebinReplacedBy);
            } catch { /* skip unreadable book */ }
        }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    return { names, renamedTo, replacedBy };
}

/** Where a link to `name` should point now, or null if it can't be resolved. */
function resolveBook(name, R) {
    let n = name;
    for (let i = 0; i < 20 && !R.names.has(n) && R.renamedTo.has(n); i++) n = R.renamedTo.get(n);
    for (let i = 0; i < 20 && R.replacedBy.has(n) && R.names.has(R.replacedBy.get(n)); i++) n = R.replacedBy.get(n);
    return R.names.has(n) ? n : null;
}

/** True when a link should be rewritten: the book is missing (renamed) or retired with a successor. */
function needsRedirect(name, R) {
    if (!name) return false;
    if (!R.names.has(name)) return true;
    return R.replacedBy.has(name) && R.names.has(R.replacedBy.get(name));
}

async function repairLinks({ quiet = false } = {}) {
    const c = ctx();
    const R = await buildRedirects();
    if (!R.renamedTo.size && !R.replacedBy.size) {
        if (!quiet) toastr.info('No rename history yet — nothing to repair.', NAME);
        return 0;
    }
    let fixed = 0;
    const fileOf = ch => String(ch?.avatar ?? '').replace(/\.[^/.]+$/, '');

    // Main books (stored in the card files).
    for (const ch of c.characters ?? []) {
        const main = ch?.data?.extensions?.world;
        if (!needsRedirect(main, R)) continue;
        const to = resolveBook(main, R);
        if (!to || to === main) continue;
        const res = await fetch('/api/characters/merge-attributes', {
            method: 'POST',
            headers: c.getRequestHeaders(),
            body: JSON.stringify({ avatar: ch.avatar, data: { extensions: { world: to } } }),
        });
        if (res.ok) {
            ch.data.extensions.world = to;
            fixed++;
            if (String(c.characters.indexOf(ch)) === String(c.characterId)) $('#character_world').val(to);
        }
    }

    // Extra books (stored in settings).
    for (const l of world_info?.charLore ?? []) {
        const ch = (c.characters ?? []).find(x => fileOf(x) === l.name);
        const main = ch?.data?.extensions?.world;
        const next = [];
        for (const b of l.extraBooks ?? []) {
            const to = needsRedirect(b, R) ? (resolveBook(b, R) ?? b) : b;
            if (to !== b) fixed++;
            if (to !== main && !next.includes(to)) next.push(to);
        }
        l.extraBooks = next;
    }
    if (world_info?.charLore) world_info.charLore = world_info.charLore.filter(l => l.extraBooks.length);

    // Global selection.
    for (let i = 0; i < selected_world_info.length; i++) {
        const b = selected_world_info[i];
        if (!needsRedirect(b, R)) continue;
        const to = resolveBook(b, R);
        if (to && to !== b) { selected_world_info[i] = to; fixed++; }
    }

    // Lore Sets.
    const sets = settings.sets ?? [];
    for (const s of sets) {
        if (s.main && needsRedirect(s.main, R)) { const to = resolveBook(s.main, R); if (to) { s.main = to; fixed++; } }
        s.extras = [...new Set((s.extras ?? []).map(b => needsRedirect(b, R) ? (resolveBook(b, R) ?? b) : b))].filter(b => b !== s.main);
    }

    if (fixed) {
        c.saveSettingsDebounced();
        toastr.success(`Repaired ${plural(fixed, 'lorebook link', 'lorebook links')} that pointed to renamed or retired books.`, NAME);
        console.log(LOG, `Repaired ${fixed} links`);
    } else if (!quiet) {
        toastr.info('All lorebook links are up to date.', NAME);
    }
    return fixed;
}

// ───────────────────────────── stale-tab guard ─────────────────────────────
//
// SillyTavern saves its whole settings file from whichever tab saves last. A tab
// opened earlier keeps old settings in memory and can overwrite newer ones.
// Tabs running LoreBin announce themselves; an older tab warns its user.

const TAB_ID = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
const TAB_STARTED = Date.now();
function startTabGuard() {
    if (typeof BroadcastChannel === 'undefined') return;
    const chan = new BroadcastChannel('lorebin-tabs');
    let warned = false;
    const warn = () => {
        if (warned) return;
        warned = true;
        toastr.warning('SillyTavern is open in another tab or window. This tab was opened earlier, so its settings may be out of date — <b>reload this tab</b> (or close it) before making changes, or it can overwrite newer settings.', 'Lorekeeper: another tab is open', { timeOut: 0, extendedTimeOut: 0, closeButton: true, escapeHtml: false });
    };
    chan.onmessage = ev => {
        const m = ev.data ?? {};
        if (m.id === TAB_ID) return;
        if (m.type === 'hello') chan.postMessage({ type: 'here', id: TAB_ID, started: TAB_STARTED });
        if (m.started > TAB_STARTED) warn();
    };
    chan.postMessage({ type: 'hello', id: TAB_ID, started: TAB_STARTED });
}

// ───────────────────────────── bin storage ─────────────────────────────

async function recordBatch(batch) {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const full = { id, ts: Date.now(), ...batch, entries: structuredClone(batch.entries) };
    await saveBatch(full);

    if (batchCollector) {
        // Bulk operation in progress: limits, bin refresh and the undo toast happen once at the end.
        batchCollector.push(id);
        return id;
    }
    await enforceLimits();
    refreshOpenBinView();

    if (full.origin === 'lorebin' || settings.toastOnOtherDeletes) {
        const what = full.kind === 'book'
            ? `Lorebook “${escapeHtml(full.book)}” deleted (${plural(full.entries.length, 'entry', 'entries')}).`
            : `${plural(full.entries.length, 'entry', 'entries')} deleted from “${escapeHtml(full.book)}”.`;
        toastr.info(`${what}<br><b>Click to undo.</b>`, NAME, {
            timeOut: settings.toastSeconds * 1000,
            extendedTimeOut: 4000,
            escapeHtml: false,
            onclick: () => restoreBatch(id),
        });
    }
    return id;
}

function metaOf(batch) {
    return {
        id: batch.id,
        ts: batch.ts,
        kind: batch.kind,
        book: batch.book,
        origin: batch.origin,
        count: batch.entries.length,
        // titles are only used for searching the bin
        titles: batch.entries.slice(0, 500).map(entryTitle),
    };
}

async function saveBatch(batch) {
    await store.setItem(batch.id, batch);
    await metaStore.setItem(batch.id, metaOf(batch));
}

async function getBatch(id) {
    return await store.getItem(id);
}

async function removeBatch(id) {
    await store.removeItem(id);
    await metaStore.removeItem(id);
}

async function clearBatches() {
    await store.clear();
    await metaStore.clear();
}

/** Summaries of every batch, newest first (cheap — doesn't read the deleted entries themselves). */
async function listBatches() {
    const items = [];
    await metaStore.iterate(value => { items.push(value); });
    return items.sort((a, b) => b.ts - a.ts);
}

/** One-time: build summaries for batches saved by LoreBin 1.0/1.1. */
async function migrateMeta() {
    const [ids, metaIds] = await Promise.all([store.keys(), metaStore.keys()]);
    const have = new Set(metaIds);
    for (const id of ids) {
        if (have.has(id)) continue;
        const batch = await store.getItem(id);
        if (batch?.entries) await metaStore.setItem(id, metaOf(batch));
    }
    for (const id of metaIds) {
        if (!ids.includes(id)) await metaStore.removeItem(id);
    }
}

async function enforceLimits() {
    // ids start with the creation timestamp, so this needs no reads at all
    const ids = (await metaStore.keys()).sort((a, b) => parseInt(b) - parseInt(a));
    const cutoff = Date.now() - settings.retentionDays * 86_400_000;
    const removals = ids.filter((id, i) => parseInt(id) < cutoff || i >= settings.maxBatches);
    for (const id of removals) await removeBatch(id);
}

// ───────────────────────────── restore ─────────────────────────────

function freeBookName(base) {
    const names = ctx().getWorldInfoNames();
    let name = `${base} (restored)`;
    let i = 2;
    while (names.includes(name)) name = `${base} (restored ${i++})`;
    return name;
}

/**
 * @param {string} id batch id
 * @param {string[]|null} uids subset of entry uids to restore, or null for all
 */
async function restoreBatch(id, uids = null, { quiet = false, deferListUpdate = false } = {}) {
    const batch = await getBatch(id);
    if (!batch) {
        if (!quiet) toastr.warning('That item is no longer in the recycle bin.', NAME);
        return false;
    }

    const toRestore = uids ? batch.entries.filter(e => uids.includes(String(e.uid))) : batch.entries;
    if (!toRestore.length && batch.kind !== 'book') return false;

    const { saveWorldInfo, loadWorldInfo, updateWorldInfoList, reloadWorldInfoEditor, getWorldInfoNames } = ctx();
    const exists = getWorldInfoNames().includes(batch.book);

    let target = batch.book;
    let data;
    let createdBook = false;

    if (batch.kind === 'book' && !uids && exists) {
        // A new book with the same name exists now — don't merge into it silently.
        target = freeBookName(batch.book);
    }

    if (getWorldInfoNames().includes(target)) {
        data = structuredClone(await loadWorldInfo(target));
        if (!data?.entries) data = { ...(data ?? {}), entries: {} };
    } else {
        data = { ...structuredClone(batch.bookMeta ?? {}), entries: {} };
        createdBook = true;
    }

    let renumbered = 0;
    for (const entry of toRestore) {
        let uid = Number(entry.uid);
        if (!Number.isFinite(uid) || uid in data.entries) {
            uid = freeUid(data);
            renumbered++;
        }
        data.entries[uid] = { ...structuredClone(entry), uid };
    }

    await saveWorldInfo(target, data, true);
    let relinked = 0;
    if (createdBook) {
        if (batch.kind === 'book' && batch.links && target === batch.book) {
            try { relinked = restoreLinks(target, batch.links); } catch (err) { console.warn(LOG, 'Could not restore links', err); }
        }
        if (!deferListUpdate) await updateWorldInfoList();
    }
    if (!deferListUpdate) reloadWorldInfoEditor(target, false);

    const restoredUids = new Set(toRestore.map(e => String(e.uid)));
    const remaining = batch.entries.filter(e => !restoredUids.has(String(e.uid)));
    if (remaining.length) await saveBatch({ ...batch, entries: remaining });
    else await removeBatch(id);

    if (!quiet) {
        let msg = `Restored ${plural(toRestore.length, 'entry', 'entries')} to “${escapeHtml(target)}”.`;
        if (createdBook) {
            msg += target === batch.book
                ? `<br>The lorebook was recreated${relinked ? ` and ${plural(relinked, 'link', 'links')} restored` : ''}. Character and chat links that pointed to this name work again.`
                : '<br>Restored under a new name because the original name is in use, so it is not linked to anything.';
        }
        if (renumbered) msg += `<br>${plural(renumbered, 'entry was', 'entries were')} given a new UID because the old one was taken.`;
        toastr.success(msg, NAME, { escapeHtml: false });
    }

    if (!deferListUpdate) {
        refreshOpenBinView();
        refreshOpenDeleteView();
    }
    return { target, count: toRestore.length, createdBook, relinked };
}

// ───────────────────────────── book links ─────────────────────────────

const avatarBase = avatar => String(avatar ?? '').replace(/\.[^/.]+$/, '');

/** Snapshot of the links SillyTavern removes when a book is deleted (so they can be put back). */
function captureLinks(name) {
    const pu = ctx().powerUserSettings ?? {};
    return {
        global: selected_world_info.includes(name),
        charExtra: (world_info?.charLore ?? []).filter(l => l.extraBooks?.includes(name)).map(l => l.name),
        personas: Object.entries(pu.persona_descriptions ?? {}).filter(([, d]) => d?.lorebook === name).map(([a]) => a),
        currentPersona: pu.persona_description_lorebook === name,
    };
}

function restoreLinks(name, links) {
    const c = ctx();
    const pu = c.powerUserSettings ?? {};
    let n = 0;
    if (links.global && !selected_world_info.includes(name)) {
        selected_world_info.push(name);
        n++;
    }
    if (links.charExtra?.length && world_info) {
        world_info.charLore ??= [];
        for (const file of links.charExtra) {
            let link = world_info.charLore.find(l => l.name === file);
            if (!link) {
                link = { name: file, extraBooks: [] };
                world_info.charLore.push(link);
            }
            if (!link.extraBooks.includes(name)) {
                link.extraBooks.push(name);
                n++;
            }
        }
    }
    for (const avatar of links.personas ?? []) {
        const d = pu.persona_descriptions?.[avatar];
        if (d && !d.lorebook) {
            d.lorebook = name;
            n++;
        }
    }
    if (links.currentPersona && !pu.persona_description_lorebook) {
        pu.persona_description_lorebook = name;
        $('#persona_lore_button').toggleClass('world_set', true);
    }
    c.saveSettingsDebounced();
    return n;
}

/** name -> links for every book, built in one pass over characters/personas. */
function buildLinkIndex() {
    const c = ctx();
    const pu = c.powerUserSettings ?? {};
    const index = new Map();
    const add = (name, link) => {
        if (!name) return;
        if (!index.has(name)) index.set(name, []);
        index.get(name).push(link);
    };
    for (const name of selected_world_info) add(name, { type: 'global', label: 'Global' });
    if (c.chatMetadata?.world_info) add(c.chatMetadata.world_info, { type: 'chat', label: 'This chat' });
    const chars = c.characters ?? [];
    const byAvatar = new Map(chars.map(ch => [avatarBase(ch?.avatar), ch]));
    for (const ch of chars) add(ch?.data?.extensions?.world, { type: 'char', label: ch.name });
    for (const l of world_info?.charLore ?? []) {
        for (const book of l.extraBooks ?? []) add(book, { type: 'char', label: `${byAvatar.get(l.name)?.name ?? l.name} (extra)` });
    }
    for (const [avatar, d] of Object.entries(pu.persona_descriptions ?? {})) {
        add(d?.lorebook, { type: 'persona', label: pu.personas?.[avatar] ?? avatar });
    }
    return index;
}

/** Everything that currently uses a book, for display. */
function describeLinks(name) {
    const c = ctx();
    const pu = c.powerUserSettings ?? {};
    const links = [];
    if (selected_world_info.includes(name)) links.push({ type: 'global', label: 'Global' });
    if (c.chatMetadata?.world_info === name) links.push({ type: 'chat', label: 'This chat' });
    const chars = (c.characters ?? []);
    for (const ch of chars) {
        if (ch?.data?.extensions?.world === name) links.push({ type: 'char', label: ch.name });
    }
    for (const l of world_info?.charLore ?? []) {
        if (l.extraBooks?.includes(name)) {
            const ch = chars.find(x => avatarBase(x?.avatar) === l.name);
            links.push({ type: 'char', label: `${ch?.name ?? l.name} (extra)` });
        }
    }
    for (const [avatar, d] of Object.entries(pu.persona_descriptions ?? {})) {
        if (d?.lorebook === name) links.push({ type: 'persona', label: pu.personas?.[avatar] ?? avatar });
    }
    return links;
}

/**
 * Books linked to what is open right now: the current character (or every
 * member of the current group), this chat, the current persona, and global.
 * Returns { char: [{book, label}], chat: [...], persona: [...], global: [...] }.
 */
function currentLinks() {
    const c = ctx();
    const pu = c.powerUserSettings ?? {};
    const out = { char: [], chat: [], persona: [], global: [] };
    const chars = c.characters ?? [];
    let members = [];
    if (c.groupId) {
        const g = (c.groups ?? []).find(x => x.id === c.groupId);
        members = (g?.members ?? []).map(a => chars.find(ch => ch?.avatar === a)).filter(Boolean);
    } else if (c.characterId !== undefined && c.characterId !== null && chars[c.characterId]) {
        members = [chars[c.characterId]];
    }
    for (const ch of members) {
        const main = ch?.data?.extensions?.world;
        if (main) out.char.push({ book: main, label: ch.name });
        const extra = (world_info?.charLore ?? []).find(l => l.name === avatarBase(ch.avatar));
        for (const b of extra?.extraBooks ?? []) out.char.push({ book: b, label: `${ch.name} · extra` });
    }
    if (c.chatMetadata?.world_info) out.chat.push({ book: c.chatMetadata.world_info, label: 'This chat' });
    if (pu.persona_description_lorebook) out.persona.push({ book: pu.persona_description_lorebook, label: c.name1 || 'Persona' });
    for (const b of selected_world_info ?? []) out.global.push({ book: b, label: 'Global' });
    return out;
}

/**
 * Books that need SillyTavern's own delete routine because it also updates the
 * open character / current persona UI. Everything else takes the fast path.
 */
function needsNativeDelete(name) {
    const pu = ctx().powerUserSettings ?? {};
    return $('#character_world').val() === name || pu.persona_description_lorebook === name;
}

async function deleteBookFast(name) {
    // window.fetch, not originalFetch: the interceptor snapshots the book into the bin.
    const res = await window.fetch('/api/worldinfo/delete', {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify({ name }),
    });
    if (!res.ok) return false;
    worldInfoCache?.delete?.(name);
    const i = selected_world_info.indexOf(name);
    if (i !== -1) selected_world_info.splice(i, 1);
    const pu = ctx().powerUserSettings ?? {};
    for (const d of Object.values(pu.persona_descriptions ?? {})) {
        if (d?.lorebook === name) d.lorebook = '';
    }
    return true;
}

/**
 * @param {string[]} names
 * @param {(done: number, total: number) => void} [onProgress]
 */
async function bulkDeleteBooks(names, onProgress = () => {}) {
    const collected = [];
    const failed = [];
    const toDelete = new Set(names);
    batchCollector = collected;
    let done = 0;
    try {
        // Snapshot links first — the clean-up below removes extra-book links.
        for (const name of names) pendingLinks.set(name, captureLinks(name));
        if (world_info?.charLore) {
            world_info.charLore = world_info.charLore
                .map(l => ({ ...l, extraBooks: (l.extraBooks ?? []).filter(b => !toDelete.has(b)) }))
                .filter(l => l.extraBooks.length);
        }

        const deleteOne = async name => {
            ownDeletes.add(name);
            try {
                const ok = needsNativeDelete(name) ? await deleteWorldInfo(name) : await deleteBookFast(name);
                if (!ok) failed.push(name);
            } catch (err) {
                console.error(LOG, `Failed to delete "${name}"`, err);
                failed.push(name);
            } finally {
                ownDeletes.delete(name);
                pendingLinks.delete(name);
                onProgress(++done, names.length);
            }
        };

        // A few at a time: fast, without hammering the server.
        const queue = [...names];
        const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
            while (queue.length) await deleteOne(queue.shift());
        });
        await Promise.all(workers);
    } finally {
        batchCollector = null;
        // One list refresh + one settings save for the whole batch, instead of one per book.
        try {
            await ctx().updateWorldInfoList();
            $('#world_editor_select').trigger('change');
        } catch (err) {
            console.warn(LOG, err);
        }
        ctx().saveSettingsDebounced();
        await enforceLimits();
        refreshOpenBinView();
    }

    const deleted = names.length - failed.length;
    if (deleted) {
        toastr.info(`${plural(deleted, 'lorebook', 'lorebooks')} deleted.<br><b>Click to undo.</b>`, NAME, {
            timeOut: settings.toastSeconds * 1000,
            extendedTimeOut: 4000,
            escapeHtml: false,
            onclick: () => restoreMany(collected),
        });
    }
    if (failed.length) {
        toastr.error(`Could not delete: ${failed.map(escapeHtml).join(', ')}`, NAME, { escapeHtml: false });
    }
    return deleted;
}

async function restoreMany(ids) {
    let items = 0;
    let entries = 0;
    let renamed = 0;
    for (const id of ids) {
        try {
            const batch = await getBatch(id);
            const r = await restoreBatch(id, null, { quiet: true, deferListUpdate: true });
            if (r) {
                items++;
                entries += r.count;
                if (batch?.kind === 'book' && r.target !== batch.book) renamed++;
            }
        } catch (err) {
            console.error(LOG, 'Restore failed', err);
        }
    }
    try {
        await ctx().updateWorldInfoList();
        const current = currentNativeBook();
        if (current) ctx().reloadWorldInfoEditor(current, false);
    } catch (err) {
        console.warn(LOG, err);
    }
    refreshOpenBinView();
    refreshOpenDeleteView();
    if (items) {
        let msg = `Restored ${plural(items, 'item', 'items')} (${plural(entries, 'entry', 'entries')}).`;
        if (renamed) msg += `<br>${plural(renamed, 'lorebook was', 'lorebooks were')} restored under a new name because the original is in use.`;
        toastr.success(msg, NAME, { escapeHtml: false });
    } else {
        toastr.warning('Nothing to restore — those items are no longer in the recycle bin.', NAME);
    }
}

// ───────────────────────────── bulk delete ─────────────────────────────

async function bulkDeleteEntries(book, uids) {
    const { loadWorldInfo, saveWorldInfo, reloadWorldInfoEditor } = ctx();
    const data = structuredClone(await loadWorldInfo(book));
    if (!data?.entries) throw new Error(`Lorebook "${book}" could not be loaded.`);

    let count = 0;
    for (const uid of uids) {
        if (uid in data.entries) {
            delete data.entries[uid];
            removeOriginalData(data, uid);
            count++;
        }
    }
    if (!count) return 0;

    ownDeletes.add(book);
    try {
        await saveWorldInfo(book, data, true);
    } finally {
        ownDeletes.delete(book);
    }
    reloadWorldInfoEditor(book, false);
    return count;
}

let deleteView = null;

const sortedBookNames = () => ctx().getWorldInfoNames().slice().sort((a, b) => a.localeCompare(b));
const bookOptions = names => names.map(n => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');

function buildEntriesPane(initialBook, names) {
    const state = {
        book: initialBook && names.includes(initialBook) ? initialBook : (currentNativeBook() ?? names[0]),
        entries: [],
        selected: new Set(),
        query: '',
        filter: 'all',
        lastClicked: null,
    };

    const root = document.createElement('div');
    root.className = 'lorebin-pane lorebin-pane-entries';
    root.innerHTML = `
        <div class="lorebin-toolbar">
            <label class="lorebin-field">
                <span>Lorebook</span>
                <select class="text_pole lorebin-book">${bookOptions(names)}</select>
            </label>
            <label class="lorebin-field lorebin-grow">
                <span>Search</span>
                <input type="search" class="text_pole lorebin-search" placeholder="Title, keywords or content…">
            </label>
            <label class="lorebin-field">
                <span>Show</span>
                <select class="text_pole lorebin-filter">
                    <option value="all">All entries</option>
                    <option value="enabled">Enabled</option>
                    <option value="disabled">Disabled</option>
                    <option value="constant">Constant (blue)</option>
                    <option value="empty">Empty content</option>
                    <option value="nokeys">No keywords (not constant)</option>
                </select>
            </label>
        </div>
        <div class="lorebin-selectbar">
            <div class="menu_button lorebin-sel-all" title="Select every entry currently shown">Select shown</div>
            <div class="menu_button lorebin-sel-none">Select none</div>
            <div class="menu_button lorebin-sel-invert" title="Invert selection among shown entries">Invert</div>
            <span class="lorebin-count"></span>
            <div class="menu_button lorebin-danger lorebin-do-delete"><i class="fa-solid fa-trash-can"></i> <span>Delete selected</span></div>
        </div>
        <div class="lorebin-hint">Tip: Shift-click a checkbox to select a range. Deleted entries go to the Recycle Bin for ${settings.retentionDays} days.</div>
        <div class="lorebin-list" role="list"></div>`;

    const $ = sel => root.querySelector(sel);
    $('.lorebin-book').value = state.book;

    const visible = () => {
        const q = state.query.trim().toLowerCase();
        return state.entries.filter(e => {
            switch (state.filter) {
                case 'enabled': if (e.disable) return false; break;
                case 'disabled': if (!e.disable) return false; break;
                case 'constant': if (!e.constant) return false; break;
                case 'empty': if ((e.content ?? '').trim()) return false; break;
                case 'nokeys': if (e.constant || (Array.isArray(e.key) && e.key.some(k => String(k).trim()))) return false; break;
            }
            if (!q) return true;
            const hay = `${e.comment ?? ''}\n${(e.key ?? []).join(', ')}\n${(e.keysecondary ?? []).join(', ')}\n${e.content ?? ''}`.toLowerCase();
            return hay.includes(q);
        });
    };

    const updateCount = () => {
        const shown = visible();
        const hiddenSelected = [...state.selected].filter(uid => !shown.some(e => String(e.uid) === uid)).length;
        let text = `${state.selected.size} selected · ${shown.length} shown · ${state.entries.length} total`;
        if (hiddenSelected) text += ` · ${hiddenSelected} selected but hidden by filter`;
        $('.lorebin-count').textContent = text;
        const btn = $('.lorebin-do-delete');
        btn.classList.toggle('disabled', state.selected.size === 0);
        btn.querySelector('span').textContent = state.selected.size ? `Delete selected (${state.selected.size})` : 'Delete selected';
    };

    const render = () => {
        const shown = visible();
        const list = $('.lorebin-list');
        if (!shown.length) {
            list.innerHTML = `<div class="lorebin-empty">${state.entries.length ? 'No entries match.' : 'This lorebook has no entries.'}</div>`;
            updateCount();
            return;
        }
        list.innerHTML = shown.map((e, i) => {
            const uid = String(e.uid);
            const keys = (e.key ?? []).filter(Boolean).join(', ');
            const content = (e.content ?? '').trim();
            const badges = [
                e.disable ? '<span class="lorebin-badge off">disabled</span>' : '',
                e.constant ? '<span class="lorebin-badge const">constant</span>' : '',
                !content ? '<span class="lorebin-badge warn">empty</span>' : '',
            ].join('');
            return `<label class="lorebin-row${state.selected.has(uid) ? ' selected' : ''}" data-uid="${escapeHtml(uid)}" data-index="${i}" role="listitem">
                <input type="checkbox" ${state.selected.has(uid) ? 'checked' : ''}>
                <span class="lorebin-uid">#${escapeHtml(uid)}</span>
                <span class="lorebin-main">
                    <span class="lorebin-name">${escapeHtml(entryTitle(e))}${badges}</span>
                    <span class="lorebin-sub">${keys ? `<i class="fa-solid fa-key"></i> ${escapeHtml(keys)} · ` : ''}${escapeHtml(content.slice(0, 140))}${content.length > 140 ? '…' : ''}</span>
                </span>
                <span class="lorebin-size" title="Characters of content">${content.length.toLocaleString()} ch</span>
            </label>`;
        }).join('');
        updateCount();
    };

    const syncSelection = () => {
        root.querySelectorAll('.lorebin-list .lorebin-row').forEach(row => {
            const on = state.selected.has(row.dataset.uid);
            row.classList.toggle('selected', on);
            row.querySelector('input').checked = on;
        });
        updateCount();
    };

    const syncBookOptions = () => {
        const current = sortedBookNames();
        const select = $('.lorebin-book');
        const shown = [...select.options].map(o => o.value);
        if (shown.join('\u0000') !== current.join('\u0000')) select.innerHTML = bookOptions(current);
        if (!current.includes(state.book)) {
            state.book = current[0] ?? null;
            state.selected.clear();
        }
        select.value = state.book ?? '';
    };

    const load = async () => {
        syncBookOptions();
        if (!state.book) {
            state.entries = [];
            render();
            return;
        }
        $('.lorebin-list').innerHTML = '<div class="lorebin-empty"><i class="fa-solid fa-spinner fa-spin"></i> Loading…</div>';
        const data = await ctx().loadWorldInfo(state.book);
        state.entries = Object.values(data?.entries ?? {}).sort((a, b) => entryTitle(a).localeCompare(entryTitle(b)));
        const valid = new Set(state.entries.map(e => String(e.uid)));
        state.selected = new Set([...state.selected].filter(uid => valid.has(uid)));
        state.lastClicked = null;
        render();
    };

    $('.lorebin-book').addEventListener('change', e => { state.book = e.target.value; state.selected.clear(); load(); });
    $('.lorebin-search').addEventListener('input', e => { state.query = e.target.value; state.lastClicked = null; render(); });
    $('.lorebin-filter').addEventListener('change', e => { state.filter = e.target.value; state.lastClicked = null; render(); });
    $('.lorebin-sel-all').addEventListener('click', () => { visible().forEach(e => state.selected.add(String(e.uid))); syncSelection(); });
    $('.lorebin-sel-none').addEventListener('click', () => { state.selected.clear(); syncSelection(); });
    $('.lorebin-sel-invert').addEventListener('click', () => {
        visible().forEach(e => {
            const uid = String(e.uid);
            state.selected.has(uid) ? state.selected.delete(uid) : state.selected.add(uid);
        });
        syncSelection();
    });

    $('.lorebin-list').addEventListener('click', ev => {
        const row = ev.target.closest('.lorebin-row');
        if (!row) return;
        ev.preventDefault();
        const uid = row.dataset.uid;
        const index = Number(row.dataset.index);
        const willSelect = !state.selected.has(uid);
        if (ev.shiftKey && state.lastClicked !== null) {
            const shown = visible();
            const [a, b] = [Math.min(index, state.lastClicked), Math.max(index, state.lastClicked)];
            for (let i = a; i <= b; i++) {
                const u = String(shown[i].uid);
                willSelect ? state.selected.add(u) : state.selected.delete(u);
            }
        } else {
            willSelect ? state.selected.add(uid) : state.selected.delete(uid);
        }
        state.lastClicked = index;
        syncSelection();
    });

    $('.lorebin-do-delete').addEventListener('click', async () => {
        if (!state.selected.size) return;
        const uids = [...state.selected];
        const picked = state.entries.filter(e => state.selected.has(String(e.uid)));
        const preview = picked.slice(0, 12).map(e => `<li>${escapeHtml(entryTitle(e))}</li>`).join('');
        const more = picked.length > 12 ? `<li>…and ${picked.length - 12} more</li>` : '';
        const ok = await ctx().Popup.show.confirm(
            `Delete ${plural(uids.length, 'entry', 'entries')} from “${escapeHtml(state.book)}”?`,
            `<ul class="lorebin-confirm-list">${preview}${more}</ul><p>They'll go to the Recycle Bin and can be restored for ${settings.retentionDays} days.</p>`,
        );
        if (!ok) return;
        try {
            const n = await bulkDeleteEntries(state.book, uids);
            state.selected.clear();
            await load();
            if (!n) toastr.warning('Nothing was deleted — the entries may already be gone.', NAME);
        } catch (err) {
            console.error(LOG, err);
            toastr.error(`Delete failed: ${escapeHtml(err.message)}`, NAME);
        }
    });

    load();
    return { el: root, reload: load };
}

function buildBooksPane() {
    const state = { books: [], selected: new Set(), query: '', filter: 'all', lastClicked: null, loadToken: 0 };

    const root = document.createElement('div');
    root.className = 'lorebin-pane lorebin-pane-books';
    root.innerHTML = `
        <div class="lorebin-toolbar">
            <label class="lorebin-field lorebin-grow">
                <span>Search</span>
                <input type="search" class="text_pole lorebin-search" placeholder="Lorebook name…">
            </label>
            <label class="lorebin-field">
                <span>Show</span>
                <select class="text_pole lorebin-filter">
                    <option value="all">All lorebooks</option>
                    <option value="unlinked">Not linked to anything</option>
                    <option value="linked">Linked to something</option>
                    <option value="empty">Empty (0 entries)</option>
                </select>
            </label>
        </div>
        <div class="lorebin-selectbar">
            <div class="menu_button lorebin-sel-all" title="Select every lorebook currently shown">Select shown</div>
            <div class="menu_button lorebin-sel-none">Select none</div>
            <div class="menu_button lorebin-sel-invert" title="Invert selection among shown lorebooks">Invert</div>
            <span class="lorebin-count"></span>
            <div class="menu_button lorebin-danger lorebin-do-delete"><i class="fa-solid fa-trash-can"></i> <span>Delete selected</span></div>
        </div>
        <div class="lorebin-hint">“Linked” covers global selection, characters (primary and extra books), personas and the current chat — other chats aren't checked. Deleted lorebooks go to the Recycle Bin; restoring one under its original name puts its global, extra-book and persona links back. <span class="lorebin-counting"></span></div>
        <div class="lorebin-list" role="list"></div>`;

    const $ = sel => root.querySelector(sel);

    const visible = () => {
        const q = state.query.trim().toLowerCase();
        return state.books.filter(b => {
            if (state.filter === 'unlinked' && b.links.length) return false;
            if (state.filter === 'linked' && !b.links.length) return false;
            if (state.filter === 'empty' && b.count !== 0) return false;
            return !q || b.name.toLowerCase().includes(q);
        });
    };

    const updateCount = () => {
        const shown = visible();
        const shownNames = new Set(shown.map(b => b.name));
        const hidden = [...state.selected].filter(n => !shownNames.has(n)).length;
        let text = `${state.selected.size} selected · ${shown.length} shown · ${state.books.length} total`;
        if (hidden) text += ` · ${hidden} selected but hidden by filter`;
        $('.lorebin-count').textContent = text;
        const btn = $('.lorebin-do-delete');
        btn.classList.toggle('disabled', state.selected.size === 0);
        btn.querySelector('span').textContent = state.selected.size ? `Delete ${plural(state.selected.size, 'lorebook', 'lorebooks')}` : 'Delete selected';
    };

    const syncSelection = () => {
        root.querySelectorAll('.lorebin-list .lorebin-row').forEach(row => {
            const on = state.selected.has(row.dataset.name);
            row.classList.toggle('selected', on);
            row.querySelector('input').checked = on;
        });
        updateCount();
    };

    const countLabel = b => b.count === null
        ? '<i class="fa-solid fa-ellipsis lorebin-pending" title="Counting entries…"></i>'
        : plural(b.count, 'entry', 'entries');

    const linkBadges = links => {
        if (!links.length) return '<span class="lorebin-badge unlinked">not linked</span>';
        const shown = links.slice(0, 4).map(l => `<span class="lorebin-badge link-${l.type}">${escapeHtml(l.label)}</span>`).join('');
        return shown + (links.length > 4 ? `<span class="lorebin-badge" title="${escapeHtml(links.slice(4).map(l => l.label).join(', '))}">+${links.length - 4}</span>` : '');
    };

    const render = () => {
        const shown = visible();
        const list = $('.lorebin-list');
        if (!shown.length) {
            list.innerHTML = `<div class="lorebin-empty">${state.books.length ? 'No lorebooks match.' : 'You have no lorebooks.'}</div>`;
            updateCount();
            return;
        }
        list.innerHTML = shown.map((b, i) => `<label class="lorebin-row${state.selected.has(b.name) ? ' selected' : ''}" data-name="${escapeHtml(b.name)}" data-index="${i}" role="listitem">
                <input type="checkbox" ${state.selected.has(b.name) ? 'checked' : ''}>
                <i class="fa-solid fa-book lorebin-book-icon"></i>
                <span class="lorebin-main">
                    <span class="lorebin-name">${escapeHtml(b.name)}${b.count === 0 ? '<span class="lorebin-badge warn">empty</span>' : ''}</span>
                    <span class="lorebin-sub lorebin-links">${linkBadges(b.links)}</span>
                </span>
                <span class="lorebin-size">${countLabel(b)}</span>
            </label>`).join('');
        updateCount();
    };

    const updateRowCount = b => {
        const row = root.querySelector(`.lorebin-row[data-name="${CSS.escape(b.name)}"]`);
        if (!row) return;
        row.querySelector('.lorebin-size').innerHTML = countLabel(b);
        const nameEl = row.querySelector('.lorebin-name');
        nameEl.querySelector('.lorebin-badge.warn')?.remove();
        if (b.count === 0) nameEl.insertAdjacentHTML('beforeend', '<span class="lorebin-badge warn">empty</span>');
    };

    const load = async () => {
        const token = ++state.loadToken;
        const names = sortedBookNames();
        state.selected = new Set([...state.selected].filter(n => names.includes(n)));
        state.lastClicked = null;
        const linkIndex = buildLinkIndex();
        state.books = names.map(name => ({
            name,
            count: entryCounts.has(name) ? entryCounts.get(name) : null,
            links: linkIndex.get(name) ?? [],
        }));
        // Show the list straight away; only books never counted before are fetched, in the background.
        render();

        const missing = state.books.filter(b => b.count === null);
        if (!missing.length) return;
        const status = $('.lorebin-counting');
        let done = 0;
        const queue = [...missing];
        const worker = async () => {
            while (queue.length) {
                if (token !== state.loadToken) return;
                const b = queue.shift();
                try {
                    const data = await fetchBookFromServer(b.name);
                    b.count = data?.entries ? Object.keys(data.entries).length : 0;
                    setEntryCount(b.name, b.count);
                } catch {
                    b.count = null;
                }
                if (token !== state.loadToken) return;
                updateRowCount(b);
                status.textContent = `Counting entries… ${++done}/${missing.length}`;
                await new Promise(r => setTimeout(r, 0));
            }
        };
        await Promise.all([worker(), worker(), worker()]);
        if (token !== state.loadToken) return;
        status.textContent = '';
        if (state.filter === 'empty') render();
    };

    $('.lorebin-search').addEventListener('input', e => { state.query = e.target.value; state.lastClicked = null; render(); });
    $('.lorebin-filter').addEventListener('change', e => { state.filter = e.target.value; state.lastClicked = null; render(); });
    $('.lorebin-sel-all').addEventListener('click', () => { visible().forEach(b => state.selected.add(b.name)); syncSelection(); });
    $('.lorebin-sel-none').addEventListener('click', () => { state.selected.clear(); syncSelection(); });
    $('.lorebin-sel-invert').addEventListener('click', () => {
        visible().forEach(b => state.selected.has(b.name) ? state.selected.delete(b.name) : state.selected.add(b.name));
        syncSelection();
    });

    $('.lorebin-list').addEventListener('click', ev => {
        const row = ev.target.closest('.lorebin-row');
        if (!row) return;
        ev.preventDefault();
        const name = row.dataset.name;
        const index = Number(row.dataset.index);
        const willSelect = !state.selected.has(name);
        if (ev.shiftKey && state.lastClicked !== null) {
            const shown = visible();
            const [a, b] = [Math.min(index, state.lastClicked), Math.max(index, state.lastClicked)];
            for (let i = a; i <= b; i++) willSelect ? state.selected.add(shown[i].name) : state.selected.delete(shown[i].name);
        } else {
            willSelect ? state.selected.add(name) : state.selected.delete(name);
        }
        state.lastClicked = index;
        syncSelection();
    });

    $('.lorebin-do-delete').addEventListener('click', async () => {
        if (!state.selected.size) return;
        const picked = state.books.filter(b => state.selected.has(b.name));
        const linked = picked.filter(b => b.links.length);
        const totalEntries = picked.reduce((n, b) => n + (b.count ?? 0), 0);
        const preview = picked.slice(0, 15).map(b => `<li>${escapeHtml(b.name)} <small>(${b.count === null ? '?' : plural(b.count, 'entry', 'entries')}${b.links.length ? ` · linked: ${escapeHtml(b.links.map(l => l.label).join(', '))}` : ''})</small></li>`).join('');
        const more = picked.length > 15 ? `<li>…and ${picked.length - 15} more</li>` : '';
        const warning = linked.length
            ? `<p class="lorebin-warn-text"><i class="fa-solid fa-triangle-exclamation"></i> ${plural(linked.length, 'of these is', 'of these are')} in use. Global, extra-book and persona links will be removed.</p>`
            : '';
        const ok = await ctx().Popup.show.confirm(
            `Delete ${plural(picked.length, 'lorebook', 'lorebooks')} (${plural(totalEntries, 'entry', 'entries')})?`,
            `<ul class="lorebin-confirm-list">${preview}${more}</ul>${warning}<p>They'll go to the Recycle Bin and can be restored for ${settings.retentionDays} days.</p>`,
        );
        if (!ok) return;
        const btn = $('.lorebin-do-delete');
        btn.classList.add('disabled');
        const label = btn.querySelector('span');
        label.textContent = 'Deleting…';
        try {
            await bulkDeleteBooks(picked.map(b => b.name), (done, total) => { label.textContent = `Deleting… ${done}/${total}`; });
            state.selected.clear();
        } finally {
            await load();
        }
    });

    return { el: root, reload: load };
}

async function openBulkDelete(initialBook = null, mode = 'entries') {
    const names = sortedBookNames();
    if (!names.length) {
        toastr.info('You have no lorebooks yet.', NAME);
        return;
    }

    const root = document.createElement('div');
    root.className = 'lorebin lorebin-delete';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-trash-can"></i> Bulk delete</h3>
        <div class="lorebin-tabs" role="tablist">
            <div class="lorebin-tab" role="tab" data-mode="entries"><i class="fa-solid fa-file-lines"></i> Entries</div>
            <div class="lorebin-tab" role="tab" data-mode="books"><i class="fa-solid fa-book"></i> Lorebooks</div>
        </div>
        <div class="lorebin-panes"></div>`;

    const panes = { entries: null, books: null };
    const host = root.querySelector('.lorebin-panes');

    const show = which => {
        if (!panes[which]) {
            panes[which] = which === 'books' ? buildBooksPane() : buildEntriesPane(initialBook, names);
            host.append(panes[which].el);
        } else {
            panes[which].reload();
        }
        for (const key of Object.keys(panes)) panes[key]?.el.classList.toggle('lorebin-hidden', key !== which);
        root.querySelectorAll('.lorebin-tab').forEach(t => t.classList.toggle('active', t.dataset.mode === which));
    };
    root.querySelectorAll('.lorebin-tab').forEach(t => t.addEventListener('click', () => show(t.dataset.mode)));
    show(mode === 'books' ? 'books' : 'entries');

    deleteView = { reload: () => { panes.entries?.reload(); panes.books?.reload(); } };
    await ctx().callGenericPopup(root, ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true });
    deleteView = null;
}

function refreshOpenDeleteView() {
    deleteView?.reload();
}

// ───────────────────────────── recycle bin view ─────────────────────────────

let binView = null;

async function openRecycleBin() {
    const root = document.createElement('div');
    root.className = 'lorebin lorebin-bin';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-recycle"></i> Lorebook recycle bin</h3>
        <div class="lorebin-toolbar">
            <label class="lorebin-field lorebin-grow">
                <span>Search</span>
                <input type="search" class="text_pole lorebin-search" placeholder="Lorebook or entry title…">
            </label>
            <div class="menu_button lorebin-danger lorebin-empty-bin" title="Permanently delete everything in the bin"><i class="fa-solid fa-dumpster"></i> Empty bin</div>
        </div>
        <div class="lorebin-selectbar">
            <div class="menu_button lorebin-check-all" title="Tick every item currently shown">Select shown</div>
            <div class="menu_button lorebin-check-none">Select none</div>
            <span class="lorebin-count"></span>
            <div class="menu_button lorebin-restore-checked disabled"><i class="fa-solid fa-rotate-left"></i> <span>Restore selected</span></div>
            <div class="menu_button lorebin-danger lorebin-purge-checked disabled" title="Permanently delete the ticked items"><i class="fa-solid fa-xmark"></i> <span>Delete forever</span></div>
        </div>
        <div class="lorebin-hint">Items are kept for ${settings.retentionDays} days (max ${settings.maxBatches} deletions), stored in this browser. A lorebook restored under its original name gets its global, extra-book and persona links back, and character/chat links to that name work again.</div>
        <div class="lorebin-list lorebin-batches"></div>`;

    const $ = sel => root.querySelector(sel);
    const state = { query: '', open: new Set(), picks: new Map(), checked: new Set(), shownIds: [] };
    /** full contents, read only for the items that are expanded */
    const fullBatches = new Map();

    const updateChecked = () => {
        const n = state.checked.size;
        $('.lorebin-count').textContent = `${n} selected · ${state.shownIds.length} shown`;
        $('.lorebin-restore-checked').classList.toggle('disabled', !n);
        $('.lorebin-purge-checked').classList.toggle('disabled', !n);
        $('.lorebin-restore-checked span').textContent = n ? `Restore selected (${n})` : 'Restore selected';
        root.querySelectorAll('.lorebin-batch').forEach(el => {
            const on = state.checked.has(el.dataset.id);
            el.classList.toggle('checked', on);
            const cb = el.querySelector('.lorebin-batch-check');
            if (cb) cb.checked = on;
        });
    };

    const render = async () => {
        const batches = await listBatches();
        const q = state.query.trim().toLowerCase();
        const shown = batches.filter(b => !q || b.book.toLowerCase().includes(q) || (b.titles ?? []).some(t => t.toLowerCase().includes(q)));
        const allIds = new Set(batches.map(b => b.id));
        state.checked = new Set([...state.checked].filter(id => allIds.has(id)));
        state.shownIds = shown.map(b => b.id);
        fullBatches.clear();
        for (const b of shown) {
            if (state.open.has(b.id)) fullBatches.set(b.id, await getBatch(b.id));
        }
        const list = $('.lorebin-batches');
        if (!shown.length) {
            updateChecked();
            list.innerHTML = `<div class="lorebin-empty">${batches.length ? 'Nothing matches.' : 'The recycle bin is empty.'}</div>`;
            return;
        }
        list.innerHTML = shown.map(b => {
            const isOpen = state.open.has(b.id);
            const picks = state.picks.get(b.id) ?? new Set();
            const headline = b.kind === 'book'
                ? `<i class="fa-solid fa-book"></i> Lorebook <b>${escapeHtml(b.book)}</b> deleted · ${plural(b.count, 'entry', 'entries')}`
                : `<i class="fa-solid fa-file-lines"></i> ${plural(b.count, 'entry', 'entries')} from <b>${escapeHtml(b.book)}</b>`;
            const origin = b.origin === 'lorebin' ? 'Bulk delete' : 'Lorebook editor';
            const entriesHtml = isOpen ? `<div class="lorebin-batch-entries">${(fullBatches.get(b.id)?.entries ?? []).map(e => {
                const uid = String(e.uid);
                const content = (e.content ?? '').trim();
                return `<label class="lorebin-row lorebin-subrow${picks.has(uid) ? ' selected' : ''}" data-uid="${escapeHtml(uid)}">
                    <input type="checkbox" ${picks.has(uid) ? 'checked' : ''}>
                    <span class="lorebin-uid">#${escapeHtml(uid)}</span>
                    <span class="lorebin-main">
                        <span class="lorebin-name">${escapeHtml(entryTitle(e))}</span>
                        <span class="lorebin-sub">${escapeHtml(content.slice(0, 160))}${content.length > 160 ? '…' : ''}</span>
                    </span>
                </label>`;
            }).join('')}
                <div class="lorebin-batch-sub-actions">
                    <div class="menu_button lorebin-restore-picked${picks.size ? '' : ' disabled'}">Restore selected (${picks.size})</div>
                </div>
            </div>` : '';
            return `<div class="lorebin-batch${isOpen ? ' open' : ''}" data-id="${escapeHtml(b.id)}">
                <div class="lorebin-batch-head">
                    <input type="checkbox" class="lorebin-batch-check" title="Select this item" ${state.checked.has(b.id) ? 'checked' : ''}>
                    <div class="lorebin-batch-toggle" title="Show entries"><i class="fa-solid fa-chevron-${isOpen ? 'down' : 'right'}"></i></div>
                    <div class="lorebin-main">
                        <span class="lorebin-name">${headline}</span>
                        <span class="lorebin-sub">${escapeHtml(formatTime(b.ts))} · ${origin}</span>
                    </div>
                    <div class="menu_button lorebin-restore" title="Restore everything in this item"><i class="fa-solid fa-rotate-left"></i> Restore</div>
                    <div class="menu_button lorebin-purge" title="Delete permanently"><i class="fa-solid fa-xmark"></i></div>
                </div>
                ${entriesHtml}
            </div>`;
        }).join('');
        updateChecked();
    };

    $('.lorebin-check-all').addEventListener('click', () => { state.shownIds.forEach(id => state.checked.add(id)); updateChecked(); });
    $('.lorebin-check-none').addEventListener('click', () => { state.checked.clear(); updateChecked(); });
    $('.lorebin-restore-checked').addEventListener('click', async () => {
        const ids = state.shownIds.filter(id => state.checked.has(id)).concat([...state.checked].filter(id => !state.shownIds.includes(id)));
        if (!ids.length) return;
        // Oldest first, so a book is recreated before entries deleted from it later are put back.
        const batches = (await listBatches()).filter(b => ids.includes(b.id)).sort((a, b) => a.ts - b.ts);
        state.checked.clear();
        await restoreMany(batches.map(b => b.id));
        render();
    });
    $('.lorebin-purge-checked').addEventListener('click', async () => {
        const ids = [...state.checked];
        if (!ids.length) return;
        const ok = await ctx().Popup.show.confirm('Delete permanently?', `${plural(ids.length, 'item', 'items')} will be removed from the recycle bin for good.`);
        if (!ok) return;
        for (const id of ids) await removeBatch(id);
        state.checked.clear();
        render();
    });

    $('.lorebin-search').addEventListener('input', e => { state.query = e.target.value; render(); });

    $('.lorebin-empty-bin').addEventListener('click', async () => {
        const count = (await listBatches()).length;
        if (!count) return;
        const ok = await ctx().Popup.show.confirm('Empty the recycle bin?', `${plural(count, 'item', 'items')} will be permanently deleted. This can't be undone.`);
        if (!ok) return;
        await clearBatches();
        render();
    });

    $('.lorebin-batches').addEventListener('click', async ev => {
        const batchEl = ev.target.closest('.lorebin-batch');
        if (!batchEl) return;
        const id = batchEl.dataset.id;

        if (ev.target.closest('.lorebin-batch-check')) {
            state.checked.has(id) ? state.checked.delete(id) : state.checked.add(id);
            updateChecked();
            return;
        }
        if (ev.target.closest('.lorebin-restore')) {
            await restoreBatch(id);
            return;
        }
        if (ev.target.closest('.lorebin-purge')) {
            const ok = await ctx().Popup.show.confirm('Delete permanently?', 'This item will be removed from the recycle bin for good.');
            if (!ok) return;
            await removeBatch(id);
            render();
            return;
        }
        if (ev.target.closest('.lorebin-restore-picked')) {
            const picks = state.picks.get(id);
            if (!picks?.size) return;
            await restoreBatch(id, [...picks]);
            state.picks.delete(id);
            return;
        }
        const sub = ev.target.closest('.lorebin-subrow');
        if (sub) {
            ev.preventDefault();
            const picks = state.picks.get(id) ?? new Set();
            const uid = sub.dataset.uid;
            picks.has(uid) ? picks.delete(uid) : picks.add(uid);
            state.picks.set(id, picks);
            render();
            return;
        }
        if (ev.target.closest('.lorebin-batch-head')) {
            state.open.has(id) ? state.open.delete(id) : state.open.add(id);
            render();
        }
    });

    binView = { render };
    render();
    await ctx().callGenericPopup(root, ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true });
    binView = null;
}

function refreshOpenBinView() {
    binView?.render();
}

// ───────────────────────────── settings & entry points ─────────────────────────────

function loadSettings() {
    const all = ctx().extensionSettings;
    if (!all[MODULE] && all[OLD_MODULE]) {
        // First run after the rename: carry over LoreBin's settings and Lore Sets.
        all[MODULE] = structuredClone(all[OLD_MODULE]);
        all[MODULE].migratedFromLoreBin = Date.now();
        ctx().saveSettingsDebounced();
    }
    all[MODULE] = Object.assign({}, DEFAULT_SETTINGS, all[MODULE] ?? {});
    settings = all[MODULE];
}

function saveSettings() {
    ctx().saveSettingsDebounced();
}

async function updateBinStats() {
    const batches = await listBatches();
    const entries = batches.reduce((n, b) => n + (b.count ?? 0), 0);
    $('#lorebin_stats').text(batches.length ? `${plural(batches.length, 'deletion', 'deletions')} · ${plural(entries, 'entry', 'entries')} in the bin` : 'The bin is empty');
}

function addSettingsPanel() {
    const html = `
    <div class="lorebin-settings">
        <div class="inline-drawer">
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>Lorekeeper</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="flex-container">
                    <div id="lorekeeper_open_ws" class="menu_button menu_button_icon"><i class="fa-solid fa-book-atlas"></i> Open Lorekeeper</div>
                    <div id="lorebin_open_delete" class="menu_button menu_button_icon"><i class="fa-solid fa-trash-can"></i> Bulk delete</div>
                    <div id="lorebin_open_bin" class="menu_button menu_button_icon"><i class="fa-solid fa-recycle"></i> Recycle bin</div>
                    <div id="lorebin_open_sets" class="menu_button menu_button_icon"><i class="fa-solid fa-layer-group"></i> Lore Sets</div>
                    <div id="lorebin_repair" class="menu_button menu_button_icon" title="Point links to renamed or retired books at their current names"><i class="fa-solid fa-link"></i> Repair links</div>
                </div>
                <small id="lorebin_stats"></small>
                <label class="checkbox_label" for="lorekeeper_wi_button">
                    <input id="lorekeeper_wi_button" type="checkbox">
                    <span>Open Lorekeeper from the World Info button in the top bar</span>
                </label>
                <label class="checkbox_label" for="lorekeeper_lore_used" title="Saved with each reply in the chat, so a theme (Yggdrasil) can show it as chips. Background generations are left out.">
                    <input id="lorekeeper_lore_used" type="checkbox">
                    <span>Remember which lorebook entries each reply used</span>
                </label>
                <label for="lorebin_retention">Keep deleted items for (days)</label>
                <input id="lorebin_retention" class="text_pole" type="number" min="1" max="365">
                <label for="lorebin_max">Max deletions kept</label>
                <input id="lorebin_max" class="text_pole" type="number" min="10" max="5000">
                <label for="lorebin_toast_secs">Undo pop-up duration (seconds)</label>
                <input id="lorebin_toast_secs" class="text_pole" type="number" min="3" max="120">
                <label class="checkbox_label" for="lorebin_toast_other">
                    <input id="lorebin_toast_other" type="checkbox">
                    <span>Show an undo pop-up for deletions made in other lorebook editors too</span>
                </label>
            </div>
        </div>
    </div>`;
    $('#extensions_settings2').append(html);

    $('#lorebin_retention').val(settings.retentionDays).on('change', function () {
        settings.retentionDays = Math.min(365, Math.max(1, Number(this.value) || DEFAULT_SETTINGS.retentionDays));
        this.value = settings.retentionDays;
        saveSettings();
        enforceLimits().then(updateBinStats);
    });
    $('#lorebin_max').val(settings.maxBatches).on('change', function () {
        settings.maxBatches = Math.min(5000, Math.max(10, Number(this.value) || DEFAULT_SETTINGS.maxBatches));
        this.value = settings.maxBatches;
        saveSettings();
        enforceLimits().then(updateBinStats);
    });
    $('#lorebin_toast_secs').val(settings.toastSeconds).on('change', function () {
        settings.toastSeconds = Math.min(120, Math.max(3, Number(this.value) || DEFAULT_SETTINGS.toastSeconds));
        this.value = settings.toastSeconds;
        saveSettings();
    });
    $('#lorebin_toast_other').prop('checked', settings.toastOnOtherDeletes).on('change', function () {
        settings.toastOnOtherDeletes = this.checked;
        saveSettings();
    });
    $('#lorekeeper_wi_button').prop('checked', settings.worldInfoButton).on('change', function () {
        settings.worldInfoButton = this.checked;
        saveSettings();
    });
    $('#lorekeeper_lore_used').prop('checked', settings.recordLoreUsed !== false).on('change', function () {
        settings.recordLoreUsed = this.checked;
        saveSettings();
    });
    $('#lorekeeper_open_ws').on('click', () => openWorkspace());
    $('#lorebin_open_delete').on('click', () => openBulkDelete());
    $('#lorebin_open_bin').on('click', () => openRecycleBin().then(updateBinStats));
    $('#lorebin_open_sets').on('click', () => openLoreSets());
    $('#lorebin_repair').on('click', () => repairLinks().catch(err => toastr.error(String(err.message), NAME)));
    $('.lorebin-settings .inline-drawer-toggle').on('click', updateBinStats);
    updateBinStats();
}

function addMenuItems() {
    const menu = $('#extensionsMenu');
    if (!menu.length) return;
    menu.append(`
        <div id="lorekeeper_menu_ws" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-book-atlas extensionsMenuExtensionButton"></div>
            <span>Lorekeeper</span>
        </div>
        <div id="lorebin_menu_delete" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-trash-can extensionsMenuExtensionButton"></div>
            <span>Bulk delete lore</span>
        </div>
        <div id="lorebin_menu_bin" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-recycle extensionsMenuExtensionButton"></div>
            <span>Lore recycle bin</span>
        </div>
        <div id="lorebin_menu_sets" class="list-group-item flex-container flexGap5 interactable" tabindex="0">
            <div class="fa-solid fa-layer-group extensionsMenuExtensionButton"></div>
            <span>Lore Sets</span>
        </div>`);
    $('#lorekeeper_menu_ws').on('click', () => openWorkspace());
    $('#lorebin_menu_sets').on('click', () => openLoreSets());
    $('#lorebin_menu_delete').on('click', () => openBulkDelete());
    $('#lorebin_menu_bin').on('click', () => openRecycleBin());
}

function addNativeEditorButtons() {
    const anchor = $('#world_refresh');
    if (!anchor.length || $('#lorebin_wi_delete').length) return;
    anchor.after(`
        <div id="lorekeeper_wi_ws" class="menu_button fa-solid fa-book-atlas" title="Open Lorekeeper"></div>
        <div id="lorebin_wi_delete" class="menu_button fa-solid fa-trash-can-arrow-up" title="Lorekeeper: bulk delete entries"></div>
        <div id="lorebin_wi_bin" class="menu_button fa-solid fa-recycle" title="Lorekeeper: recycle bin"></div>
        <div id="lorebin_wi_sets" class="menu_button fa-solid fa-layer-group" title="Lorekeeper: Lore Sets"></div>`);
    $('#lorekeeper_wi_ws').on('click', () => openWorkspace(currentNativeBook()));
    $('#lorebin_wi_sets').on('click', () => openLoreSets());
    $('#lorebin_wi_delete').on('click', () => openBulkDelete(currentNativeBook()));
    $('#lorebin_wi_bin').on('click', () => openRecycleBin());
}

/**
 * The top bar's World Info button opens Lorekeeper instead of the classic drawer
 * (when the setting is on). Capture phase, so SillyTavern's own handler never runs.
 * Holding Alt opens the classic drawer anyway.
 */
function takeOverWorldInfoButton() {
    document.addEventListener('click', ev => {
        if (!settings.worldInfoButton || ev.altKey) return;
        const toggle = ev.target instanceof Element && ev.target.closest('#WI-SP-button .drawer-toggle');
        if (!toggle) return;
        // Let a click close the classic drawer if it is somehow open.
        if (document.getElementById('WorldInfo')?.classList.contains('openDrawer')) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        isWorkspaceOpen() ? null : openWorkspace();
    }, true);
}

/** LoreBin is the old name of this extension. If it is still switched on, offer to turn it off. */
async function offerToRetireLoreBin() {
    const c = ctx();
    const disabled = c.extensionSettings.disabledExtensions ?? [];
    const lorebinKey = 'third-party/SillyTavern-LoreBin';
    const drawerKey = 'third-party/SillyTavern-WorldInfoDrawer';
    const drawerOn = !!document.querySelector('script[src*="SillyTavern-WorldInfoDrawer"]') && !disabled.includes(drawerKey);
    const html = `<h3>Lorekeeper replaces LoreBin</h3>
        <p>LoreBin is still switched on. Lorekeeper is the same extension under its new name (with the new lorebook workspace), so only one of them should run.</p>
        <p>Your settings, Lore Sets and recycle bin carry over.</p>
        ${drawerOn ? '<p>WorldInfoDrawer is on too. Lorekeeper does the same job without slowing your phone down, so it is switched off as well.</p>' : ''}
        <p>Turn ${drawerOn ? 'them' : 'it'} off and reload now?</p>`;
    const ok = await c.callGenericPopup(html, c.POPUP_TYPE.CONFIRM, '', { okButton: 'Turn off and reload', cancelButton: 'Not now' });
    if (!ok) return;
    if (!disabled.includes(lorebinKey)) disabled.push(lorebinKey);
    if (drawerOn && !disabled.includes(drawerKey)) disabled.push(drawerKey);
    c.extensionSettings.disabledExtensions = disabled;
    await saveAllSettingsNow();
    setTimeout(() => location.reload(), 300);
}

function registerSlashCommands() {
    const { SlashCommandParser, SlashCommand } = ctx();
    if (!SlashCommandParser || !SlashCommand) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorekeeper',
        callback: async (_args, value) => { openWorkspace(String(value ?? '').trim() || null); return ''; },
        helpString: 'Open the Lorekeeper workspace. Optionally pass a lorebook name to open it.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lorebin',
        callback: async () => { openRecycleBin(); return ''; },
        helpString: 'Open the Lorekeeper lorebook recycle bin.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'lore-bulkdelete',
        callback: async (args, value) => {
            openBulkDelete(String(value ?? '').trim() || null, String(args?.mode ?? '') === 'books' ? 'books' : 'entries');
            return '';
        },
        helpString: 'Open Lorekeeper bulk delete. Optionally pass a lorebook name, or <code>mode=books</code> to open the Lorebooks tab.',
    }));
}

jQuery(async () => {
    if (LOREBIN_RUNNING) {
        console.warn(LOG, 'LoreBin is still switched on; Lorekeeper stays idle until it is turned off.');
        setTimeout(() => offerToRetireLoreBin().catch(err => console.error(LOG, err)), 2500);
        return;
    }
    try {
        loadSettings();
        addSettingsPanel();
        addMenuItems();
        addNativeEditorButtons();
        registerSlashCommands();
        initLoreSets({ settings: () => settings, save: saveSettings });
        initWorkspace({
            settings: () => settings, save: saveSettings, cacheStore, originalFetch,
            openBulkDelete, openRecycleBin, openLoreSets, repairLinks, describeLinks, currentLinks,
            deleteBook: async name => {
                ownDeletes.add(name);
                try {
                    if (needsNativeDelete(name)) await deleteWorldInfo(name);
                    else if (!await deleteBookFast(name)) return false;
                    await ctx().updateWorldInfoList?.();
                    return true;
                } finally { ownDeletes.delete(name); }
            },
        });
        takeOverWorldInfoButton();
        initLoreUsed({ settings: () => settings });
        try {
            const saved = await cacheStore.getItem('entryCounts');
            if (saved && typeof saved === 'object') {
                for (const [name, count] of Object.entries(saved)) if (!entryCounts.has(name)) entryCounts.set(name, count);
            }
        } catch (err) {
            console.warn(LOG, 'Could not read cached entry counts', err);
        }
        startTabGuard();
        await migrateMeta();
        // Give SillyTavern a moment to finish loading characters, then fix any reverted links.
        setTimeout(() => repairLinks({ quiet: true }).catch(err => console.warn(LOG, 'Link repair failed', err)), 4000);
        await enforceLimits();
        console.log(LOG, 'ready');
    } catch (err) {
        console.error(LOG, 'init failed', err);
    }
});

// Exposed for other extensions / debugging (also under the old name).
if (!LOREBIN_RUNNING) window.Lorekeeper = window.LoreBin = { openWorkspace, openEntry: (book, uid) => openWorkspace(book, uid), loreUsed, _workspace: _workspaceState, openBulkDelete, openRecycleBin, restoreBatch, restoreMany, listBatches, bulkDeleteEntries, bulkDeleteBooks, describeLinks, openLoreSets, loreSets: getLoreSetsApi(), repairLinks };

// 2.7.0: the "Show" filter in the Lorekeeper windows (bulk delete, lorebooks, Lore Set cards) as a chip with an ×,
// under the search boxes, so it is clear when something is hidden.
document.addEventListener('change', ev => {
    const sel = ev.target instanceof Element ? ev.target.closest('.lorebin select.lorebin-filter') : null;
    const bar = sel?.closest('.lorebin-toolbar');
    if (!bar) return;
    let box = bar.nextElementSibling;
    if (!box?.classList.contains('lorebin-fbar')) {
        box = document.createElement('div');
        box.className = 'lk-fbar lorebin-fbar';
        box.innerHTML = '<span>Filtered by</span><button type="button" class="lk-fchip" title="Remove this filter"><span></span><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>';
        box.querySelector('button').addEventListener('click', () => { sel.value = 'all'; sel.dispatchEvent(new Event('change', { bubbles: true })); sel.focus(); });
        bar.after(box);
    }
    box.hidden = sel.value === 'all';
    const label = sel.selectedOptions[0]?.textContent ?? '';
    box.querySelector('button > span').textContent = label;
    box.querySelector('button').setAttribute('aria-label', `Remove filter: ${label}`);
});
