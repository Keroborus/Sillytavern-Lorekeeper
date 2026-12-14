/**
 * Lorekeeper workspace — a full-screen lorebook editor.
 *
 * Left: folders and books. Clicking a book opens its entries underneath it.
 * Right: the open book's information and the selected entry's editor.
 *
 * Only the open book's entries are ever put on the page, and the editor shows
 * one entry at a time, so the page stays small (this is what keeps phones fast).
 *
 * Folders are each book's own `metadata.folder` (the same place WorldInfoDrawer
 * keeps them), so nothing changes when switching between the two.
 */

import {
    world_names, loadWorldInfo, saveWorldInfo, createWorldInfoEntry, createNewWorldInfo,
    moveWorldInfoEntry, showWorldEditor, getFreeWorldName, updateWorldInfoList, world_info_position,
} from '../../../world-info.js';
import { openActivationSettings } from './activation.js';

const LOG = '[Lorekeeper/Workspace]';
const ctx = () => SillyTavern.getContext();

/** @type {any} */
let D = null;

const VIEWS = ['All', 'On', 'Off', 'Always on'];
/** 2.7.0: the entry filter in use, as a chip with an × */
const viewChip = () => (S.view ? `<span class="lk-fbar"><span class="lk-faint">Filtered by</span><button type="button" class="lk-fchip" data-act="clear-view" title="Remove this filter" aria-label="Remove filter: ${VIEWS[S.view]}">${VIEWS[S.view]}<i class="fa-solid fa-xmark" aria-hidden="true"></i></button></span>` : '');
const SORTS = ['Priority', 'Title', 'Tokens', 'Newest', 'Custom'];
const CUSTOM_SORT = 4;
const HIT_LIMIT_PER_BOOK = 5;
const HIT_LIMIT_TOTAL = 150;
const UNFILED = '';
const TRIGGERS = [['normal', 'Normal'], ['continue', 'Continue'], ['impersonate', 'Impersonate'], ['swipe', 'Swipe'], ['regenerate', 'Regenerate'], ['quiet', 'Quiet']];
const POSITIONS = [
    [world_info_position.before, 'Before character'],
    [world_info_position.after, 'After character'],
    [world_info_position.ANTop, 'Top of Author\'s Note'],
    [world_info_position.ANBottom, 'Bottom of Author\'s Note'],
    [world_info_position.atDepth, 'At depth'],
    [world_info_position.EMTop, 'Before examples'],
    [world_info_position.EMBottom, 'After examples'],
    [world_info_position.outlet, 'Outlet'],
];
const SHORT_POS = { 0: 'Before char', 1: 'After char', 2: 'AN top', 3: 'AN bottom', 4: 'At depth', 5: 'Before examples', 6: 'After examples', 7: 'Outlet' };
const LOGIC = [[0, 'Any key, and any secondary'], [3, 'Any key, and all secondary'], [2, 'Any key, and no secondary'], [1, 'Any key, but not all secondary']];
const MATCH_ALSO = [
    ['matchCharacterDescription', 'Also scan character description'],
    ['matchCharacterPersonality', 'Also scan character personality'],
    ['matchScenario', 'Also scan scenario'],
    ['matchPersonaDescription', 'Also scan persona description'],
    ['matchCharacterDepthPrompt', 'Also scan character\'s note'],
    ['matchCreatorNotes', 'Also scan creator\'s notes'],
];

const S = {
    root: /** @type {HTMLElement|null} */ (null),
    book: /** @type {string|null} */ (null),
    data: /** @type {any} */ (null),
    sel: /** @type {number|null} */ (null),
    q: '',
    bq: '',
    view: 0,
    adv: false,
    editNotes: false,
    /** uid of the book-page row being edited in place */
    ovEdit: /** @type {number|null} */ (null),
    /** book name -> labels of what it is linked to right now (char, chat, persona, global) */
    linked: new Map(),
    narrowView: 'list',
    /** content -> token count */
    tokens: new Map(),
    /** book name -> { folder, count, notes } */
    info: new Map(),
    infoLoaded: false,
    /** book name -> searchable entries [{ uid, title, keys, content, hay }] (read once per session) */
    index: new Map(),
    indexDone: 0,
    infoLoading: false,
    saveTimer: /** @type {any} */ (null),
    dirty: false,
    lastSaved: '',
    status: '',
    renameFrom: /** @type {string|null} */ (null),
    lastSavedElsewhere: { name: '', at: 0 },
};

// ───────────────────────────── helpers ─────────────────────────────

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
const plural = (n, one, many) => `${n.toLocaleString()} ${n === 1 ? one : many}`;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const ws = () => {
    const s = D.settings();
    s.ws ??= {};
    s.ws.openFolders ??= [];
    s.ws.folders ??= [];
    s.ws.sort ??= 0;
    return s.ws;
};
const sortIndex = () => Math.min(SORTS.length - 1, Math.max(0, Number(ws().sort) || 0));
const names = () => (world_names ?? []).slice();
const isNarrow = () => window.matchMedia('(max-width: 760px)').matches;

function entryTitle(e) {
    return String(e?.comment ?? '').trim() || (e?.key ?? []).filter(Boolean).join(', ') || `Entry ${e?.uid}`;
}

function folderOf(name) {
    return S.info.get(name)?.folder ?? UNFILED;
}

function tokenCount(text) {
    return S.tokens.get(text ?? '');
}

async function countTokens(text) {
    text ??= '';
    if (S.tokens.has(text)) return S.tokens.get(text);
    let n;
    try {
        n = await ctx().getTokenCountAsync(text);
    } catch {
        n = Math.round(text.length / 3.6);
    }
    S.tokens.set(text, n);
    return n;
}

/** Book info (folder, entry count, notes) from a book's data. */
function infoFrom(data) {
    return {
        folder: String(data?.metadata?.folder ?? '').trim(),
        count: Object.keys(data?.entries ?? {}).length,
        notes: String(data?.metadata?.notes ?? ''),
    };
}

/** Searchable copy of a book's entries: title, keywords (primary and secondary) and content. */
function indexFrom(data) {
    return Object.values(data?.entries ?? {}).map(e => {
        const title = entryTitle(e);
        const keys = [...(e.key ?? []), ...(e.keysecondary ?? [])].filter(Boolean);
        const content = String(e.content ?? '');
        return { uid: Number(e.uid), title, keys, content, off: !!e.disable, always: !!e.constant, hay: `${title}\n${keys.join('\n')}\n${content}`.toLowerCase() };
    });
}

function remember(name, data) {
    S.info.set(name, infoFrom(data));
    S.index.set(name, indexFrom(data));
}

const termsOf = q => q.trim().toLowerCase().split(/\s+/).filter(Boolean);
const hasAll = (hay, terms) => terms.every(t => hay.includes(t));

let infoSaveTimer = null;
function persistInfo() {
    clearTimeout(infoSaveTimer);
    infoSaveTimer = setTimeout(() => {
        D.cacheStore.setItem('workspaceBookInfo', Object.fromEntries(S.info)).catch(() => {});
    }, 1500);
}

/** Reads every book once per session for its folder and entry count. Data is not kept. */
async function loadAllInfo() {
    if (S.infoLoaded || S.infoLoading) return;
    S.infoLoading = true;
    const queue = names();
    const headers = ctx().getRequestHeaders();
    let done = 0;
    const worker = async () => {
        while (queue.length) {
            const name = queue.shift();
            try {
                const res = await D.originalFetch('/api/worldinfo/get', { method: 'POST', headers, body: JSON.stringify({ name }), cache: 'no-cache' });
                if (res.ok) remember(name, await res.json());
            } catch (err) {
                console.warn(LOG, 'Could not read', name, err);
            }
            S.indexDone = ++done;
            if (done % 12 === 0 && S.root) renderTree();
        }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    for (const n of [...S.info.keys()]) if (!world_names.includes(n)) { S.info.delete(n); S.index.delete(n); }
    S.infoLoaded = true;
    S.infoLoading = false;
    persistInfo();
    if (S.root) renderTree();
}

/** All folder names: from the books, plus empty folders the user made. */
function allFolders() {
    const set = new Set(ws().folders);
    for (const n of names()) {
        const f = folderOf(n);
        if (f) set.add(f);
    }
    return [...set].sort((a, b) => {
        // "Retired" (and similar archive folders) go last.
        const ra = /^retired/i.test(a), rb = /^retired/i.test(b);
        if (ra !== rb) return ra ? 1 : -1;
        return collator.compare(a, b);
    });
}

function seedFoldersFromDrawer() {
    if (ws().seededFromDrawer) return;
    ws().seededFromDrawer = true;
    try {
        const raw = JSON.parse(localStorage.getItem('stwid--folder-registry') ?? 'null');
        const list = Array.isArray(raw) ? raw : (raw && typeof raw === 'object' ? Object.keys(raw) : []);
        for (const f of list) {
            const name = typeof f === 'string' ? f : f?.name;
            if (name && !ws().folders.includes(name)) ws().folders.push(name);
        }
    } catch { /* no registry */ }
    D.save();
}

function sortedEntries() {
    const list = Object.values(S.data?.entries ?? {});
    const by = sortIndex();
    const tok = e => tokenCount(e.content) ?? 0;
    list.sort((a, b) => {
        if (by === 1) return collator.compare(entryTitle(a), entryTitle(b));
        if (by === 2) return tok(b) - tok(a) || collator.compare(entryTitle(a), entryTitle(b));
        if (by === 3) return Number(b.uid) - Number(a.uid);
        if (by === CUSTOM_SORT) return (Number(a.displayIndex ?? 1e9) - Number(b.displayIndex ?? 1e9)) || (Number(a.uid) - Number(b.uid));
        return (Number(!!b.constant) - Number(!!a.constant)) || (Number(b.order) - Number(a.order)) || collator.compare(entryTitle(a), entryTitle(b));
    });
    return list;
}

function visibleEntries() {
    // the book's own filter, plus the search box while it is in use
    const terms = termsOf(`${S.q} ${S.bq}`);
    const v = VIEWS[S.view];
    return sortedEntries().filter(e => {
        if (v === 'On' && e.disable) return false;
        if (v === 'Off' && !e.disable) return false;
        if (v === 'Always on' && !e.constant) return false;
        if (terms.length) {
            const hay = `${entryTitle(e)}\n${(e.key ?? []).join('\n')}\n${(e.keysecondary ?? []).join('\n')}\n${e.content ?? ''}`.toLowerCase();
            if (!hasAll(hay, terms)) return false;
        }
        return true;
    });
}

function currentEntry() {
    return S.sel === null ? null : S.data?.entries?.[S.sel] ?? null;
}

// ───────────────────────────── saving ─────────────────────────────

function setStatus(text) {
    S.status = text;
    const el = S.root?.querySelector('.lk-status');
    if (el) el.textContent = text;
}

function scheduleSave() {
    if (!S.book || !S.data) return;
    S.dirty = true;
    setStatus('Saving…');
    clearTimeout(S.saveTimer);
    S.saveTimer = setTimeout(flushSave, 700);
}

async function flushSave() {
    clearTimeout(S.saveTimer);
    if (!S.dirty || !S.book || !S.data) return;
    S.dirty = false;
    const copy = structuredClone(S.data);
    S.lastSaved = JSON.stringify(copy);
    try {
        await saveWorldInfo(S.book, copy, true);
        remember(S.book, copy);
        persistInfo();
        setStatus('Saved');
    } catch (err) {
        console.error(LOG, 'Save failed', err);
        setStatus('Could not save');
        toastr.error(`Could not save ${esc(S.book)}: ${esc(err?.message ?? err)}`, 'Lorekeeper');
    }
}

// ───────────────────────────── auto-filing (2.8.0) ─────────────────────────────
// A book whose name starts with a rule's prefix, and that isn't in a folder yet, is filed in the rule's
// folder: when it's saved (new books from MemoryBooks, Tracker Enhanced's milestones) and once at startup.
// Only unfiled books are filed, so moving one by hand afterwards sticks. Rules: ws().autoFile, edited from
// any folder's menu ("Auto-file rules…").
const AUTO_FILE_DEFAULT = [
    { prefix: '~ Milestones', folder: '6 · Chat · Memory & Timelines' },
    { prefix: 'Ω - ', folder: '6 · Chat · Memory & Timelines' },
];
function autoFileRules() {
    const w = ws();
    if (!Array.isArray(w.autoFile)) { w.autoFile = AUTO_FILE_DEFAULT.map(r => ({ ...r })); D.save(); }
    return w.autoFile.filter(r => r && String(r.prefix ?? '').trim() && String(r.folder ?? '').trim());
}
const autoFolderFor = name => {
    const n = String(name ?? '').toLowerCase();
    return String(autoFileRules().find(r => n.startsWith(String(r.prefix).toLowerCase()))?.folder ?? '').trim();
};
const autoFileTimers = new Map();
/** Files `name` if a rule matches and it's unfiled. Waits for saves to settle: the new book is usually written again at once. */
function scheduleAutoFile(name, delay = 2000) {
    if (!autoFolderFor(name)) return;
    clearTimeout(autoFileTimers.get(name));
    autoFileTimers.set(name, setTimeout(() => { autoFileTimers.delete(name); autoFile(name).catch(err => console.warn(LOG, 'Could not file', name, err)); }, delay));
}
async function autoFile(name) {
    const folder = autoFolderFor(name);
    if (!folder || !world_names.includes(name)) return false;
    if (name === S.book && S.data) { if (String(S.data.metadata?.folder ?? '').trim()) return false; }
    else {
        const data = await loadWorldInfo(name);
        if (!data || String(data.metadata?.folder ?? '').trim()) return false;
    }
    await moveBook(name, folder);
    if (!ws().folders.includes(folder)) { ws().folders.push(folder); D.save(); }
    console.log(LOG, `Filed "${name}" in "${folder}" (auto-file rule)`);
    return true;
}
/** Once per session: every unfiled book that matches a rule. */
async function autoFileSweep() {
    for (const n of names()) {
        if (!autoFolderFor(n) || S.info.get(n)?.folder) continue;
        try { await autoFile(n); } catch (err) { console.warn(LOG, 'Could not file', n, err); }
    }
}
async function editAutoFileRules() {
    const text = autoFileRules().map(r => `${r.prefix} → ${r.folder}`).join('\n');
    const raw = await ctx().Popup.show.input('Auto-file rules', 'One rule per line: <b>name starts with → folder</b>. Only books that aren\'t in a folder yet are filed, when they\'re saved.', text, { rows: 6 });
    if (raw == null) return;
    const rules = String(raw).split(/\r?\n/).map(l => l.split(/\s*(?:→|=>|->)\s*/)).filter(p => p.length === 2 && p[0] && p[1].trim()).map(([prefix, folder]) => ({ prefix, folder: folder.trim() }));
    ws().autoFile = rules;
    D.save();
    toastr.info(rules.length ? `${rules.length} auto-file rule${rules.length === 1 ? '' : 's'} saved.` : 'Auto-filing is off (no rules).', 'Lorekeeper');
    await autoFileSweep();
}

/** Called for every lorebook save SillyTavern makes (from any editor). */
export function noteBookSaved(name, data) {
    if (!name || !data) return;
    const before = S.info.get(name);
    const now = infoFrom(data);
    remember(name, data);
    persistInfo();
    if (!now.folder) scheduleAutoFile(name);
    S.lastSavedElsewhere = { name, at: Date.now() };
    if (!S.root) return;
    if (name === S.book && !S.dirty && JSON.stringify(data) !== S.lastSaved) {
        // Changed in another editor: show the new version.
        S.data = structuredClone(data);
        if (S.sel !== null && !S.data.entries?.[S.sel]) S.sel = null;
        renderAll();
        return;
    }
    if (!before || before.folder !== now.folder || before.count !== now.count || !world_names.includes(name)) renderTree();
}

/** Called for every lorebook delete. */
export function noteBookDeleted(name) {
    S.info.delete(name);
    S.index.delete(name);
    persistInfo();
    if (!S.root) return;
    if (name === S.book) {
        const recent = S.lastSavedElsewhere;
        if (S.renameFrom === name && recent.name && recent.name !== name && Date.now() - recent.at < 15000) {
            S.book = recent.name;
            S.renameFrom = null;
            loadWorldInfo(S.book).then(d => {
                S.data = d;
                S.lastSaved = JSON.stringify(d);
                renderAll();
                // SillyTavern refreshes its book list a moment after a rename
                setTimeout(renderAll, 600);
                setTimeout(renderAll, 1500);
            });
            return;
        }
        S.book = null;
        S.data = null;
        S.sel = null;
    }
    // world_names updates a moment later
    setTimeout(renderAll, 400);
}

// ───────────────────────────── opening ─────────────────────────────

export function isWorkspaceOpen() {
    return !!S.root;
}

/** Opens the workspace, optionally on a book, and (2.4.0) on one of its entries by uid. */
export async function openWorkspace(bookName = null, uid = null) {
    if (!S.root) build();
    seedFoldersFromDrawer();
    const target = bookName && world_names.includes(bookName) ? bookName : (S.book ?? (world_names.includes(ws().lastBook) ? ws().lastBook : null));
    renderAll();
    loadAllInfo().catch(err => console.warn(LOG, err));
    if (target && target !== S.book) await openBook(target);
    else if (target) renderAll();
    const id = uid == null || uid === '' ? NaN : Number(uid);
    if (target && target === bookName && Number.isFinite(id) && S.data?.entries && Object.values(S.data.entries).some(e => Number(e.uid) === id)) {
        S.q = '';
        renderTree();
        await selectEntry(id);
    }
}

async function closeWorkspace() {
    endDrag();
    await flushSave();
    S.root?.remove();
    S.root = null;
    document.documentElement.classList.remove('lk-ws-open');
    document.removeEventListener('keydown', onKey, true);
}

async function openBook(name, { keepSelection = false, reveal = false } = {}) {
    await flushSave();
    if (!name) {
        S.book = null; S.data = null; S.sel = null;
        renderAll();
        return;
    }
    const data = await loadWorldInfo(name);
    if (!data) {
        toastr.warning(`Could not open ${esc(name)}.`, 'Lorekeeper');
        return;
    }
    S.book = name;
    S.data = data;
    S.lastSaved = JSON.stringify(data);
    if (!keepSelection) {
        S.sel = null;
        S.q = '';
        S.adv = false;
        S.editNotes = false;
        S.ovEdit = null;
    }
    remember(name, data);
    const f = folderOf(name);
    if (!ws().openFolders.includes(f)) ws().openFolders.push(f);
    ws().lastBook = name;
    D.save();
    renderAll();
    if (reveal) S.root?.querySelector(`.lk-folder .lk-bookwrap[data-book="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
    // Token counts for the whole book, then refresh what shows them.
    // 2.4.2: in the background, so the book and its entry open at once (the editor used to wait for every
    // entry of a 600-entry book to be counted, about 4 s), and in batches of eight.
    countBook(name, data);
}

async function countBook(name, data) {
    const entries = Object.values(data.entries ?? {}).filter(e => !S.tokens.has(e.content ?? ''));
    for (let i = 0; i < entries.length; i += 8) {
        if (S.book !== name) return;
        await Promise.all(entries.slice(i, i + 8).map(e => countTokens(e.content)));
    }
    if (S.book === name && entries.length) {
        // the numbers go into the rows already drawn, so a filter you're typing in keeps its place
        const byUid = new Map(Object.values(S.data?.entries ?? {}).map(e => [String(e.uid), e]));
        for (const row of S.root?.querySelectorAll('.lk-entries .lk-entry[data-uid]') ?? []) {
            const e = byUid.get(row.dataset.uid), small = row.querySelector(':scope > small');
            if (e && small) small.textContent = tokenCount(e.content) ?? '';
        }
        if (SORTS[sortIndex()] === 'Tokens') renderEntryList();   // the order depends on the counts
        renderBookHeader();
        renderEditorMeta();
        if (currentEntry() === null && !S.ovEdit) renderOverviewList();
    }
}

// ───────────────────────────── building ─────────────────────────────

function build() {
    const root = document.createElement('div');
    root.className = 'lk-ws';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-label', 'Lorekeeper');
    root.dataset.view = 'list';
    root.innerHTML = `
        <nav class="lk-side" aria-label="Lorebooks">
            <div class="lk-side-head">
                <button type="button" class="lk-icon-btn lk-back" data-act="close" aria-label="Close Lorekeeper" title="Close (Esc)"><i class="fa-solid fa-arrow-left"></i></button>
                <div class="lk-brand"><span class="lk-kicker">Lorekeeper</span><span class="lk-brand-title">Lorebooks</span></div>
            </div>
            <label class="lk-search"><i class="fa-solid fa-magnifying-glass"></i><input type="search" class="lk-book-search" placeholder="Search books and entries" aria-label="Search books, notes, entry titles, keywords and text"></label>
            <div class="lk-side-actions">
                <button type="button" class="lk-btn lk-primary" data-act="new-book"><i class="fa-solid fa-plus"></i>New book</button>
                <button type="button" class="lk-btn" data-act="import"><i class="fa-solid fa-file-import"></i>Import</button>
            </div>
            <div class="lk-tree"></div>
            <h4 class="lk-section">Tools</h4>
            <div class="lk-tools">
                <button type="button" class="lk-row" data-act="sets"><i class="fa-solid fa-layer-group"></i><span>Lore Sets</span></button>
                <button type="button" class="lk-row" data-act="activation"><i class="fa-solid fa-sliders"></i><span>Activation settings</span></button>
                <button type="button" class="lk-row" data-act="bulk"><i class="fa-solid fa-trash-can-arrow-up"></i><span>Bulk delete</span></button>
                <button type="button" class="lk-row" data-act="bin"><i class="fa-solid fa-recycle"></i><span>Recycle bin</span></button>
                <button type="button" class="lk-row" data-act="repair"><i class="fa-solid fa-link"></i><span>Repair links</span></button>
            </div>
        </nav>
        <main class="lk-main">
            <div class="lk-narrow-bar"><button type="button" class="lk-icon-btn" data-act="back" aria-label="Back to the list"><i class="fa-solid fa-arrow-left"></i></button><span class="lk-narrow-title"></span></div>
            <header class="lk-book"></header>
            <section class="lk-editor" aria-label="Entry editor"></section>
        </main>`;
    document.body.append(root);
    S.root = root;
    document.documentElement.classList.add('lk-ws-open');

    root.addEventListener('click', onClick);
    root.addEventListener('input', onInput);
    root.addEventListener('change', onChange);
    root.addEventListener('keydown', onFieldKey);
    root.addEventListener('focusout', onBlur);
    document.addEventListener('keydown', onKey, true);
    let searchTimer = null;
    root.querySelector('.lk-book-search').addEventListener('input', ev => {
        S.bq = ev.target.value;
        clearTimeout(searchTimer);
        searchTimer = setTimeout(renderTree, 160);
    });
    root.addEventListener('pointerdown', onPointerDown);
}

function onKey(ev) {
    if (ev.key !== 'Escape' || !S.root) return;
    if (document.querySelector('dialog[open]')) return; // a SillyTavern popup is on top
    if (S.root.querySelector('.lk-menu')) { closeMenu(); ev.stopPropagation(); return; }
    if (isNarrow() && S.root.dataset.view === 'main') { setNarrowView('list'); ev.stopPropagation(); return; }
    ev.stopPropagation();
    closeWorkspace();
}

function setNarrowView(view) {
    S.narrowView = view;
    if (S.root) S.root.dataset.view = view;
    if (view === 'main') S.root?.querySelector('.lk-main')?.scrollTo?.(0, 0);
}

// ───────────────────────────── rendering ─────────────────────────────

function renderAll() {
    if (!S.root) return;
    renderTree();
    renderBookHeader();
    renderEditor();
    S.root.dataset.view = S.narrowView;
    S.root.querySelector('.lk-narrow-title').textContent = S.book ?? '';
}

/** Search every book: names, folders and notes, plus each entry's title, keywords and text. */
function searchAll(query) {
    const terms = termsOf(query);
    const out = new Map();
    let entries = 0;
    for (const name of names()) {
        const info = S.info.get(name);
        const bookHay = `${name}\n${info?.folder ?? ''}\n${info?.notes ?? ''}`.toLowerCase();
        const bookHit = hasAll(bookHay, terms);
        const hits = (S.index.get(name) ?? []).filter(e => hasAll(e.hay, terms));
        if (bookHit || hits.length) {
            out.set(name, { bookHit, hits });
            entries += hits.length;
        }
    }
    return { results: out, entries, terms };
}

/** A short piece of text around the first match, with the matches marked. */
function snippet(hit, terms) {
    const mark = text => {
        let html = esc(text);
        for (const t of terms) {
            const re = new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
            html = html.replace(re, m => `<mark>${m}</mark>`);
        }
        return html;
    };
    const key = hit.keys.find(k => terms.some(t => k.toLowerCase().includes(t)));
    const lower = hit.content.toLowerCase();
    const at = Math.min(...terms.map(t => lower.indexOf(t)).filter(i => i >= 0));
    if (Number.isFinite(at)) {
        const start = Math.max(0, at - 36);
        const piece = hit.content.slice(start, at + 70).replace(/\s+/g, ' ');
        return `${start > 0 ? '…' : ''}${mark(piece)}…`;
    }
    if (key) return `Keyword: ${mark(key)}`;
    return '';
}

function renderTree() {
    const tree = S.root?.querySelector('.lk-tree');
    if (!tree) return;
    const scroll = S.root.querySelector('.lk-side').scrollTop;
    const searching = termsOf(S.bq).length > 0;
    const found = searching ? searchAll(S.bq) : null;
    const groups = new Map(allFolders().map(f => [f, []]));
    groups.set(UNFILED, []);
    for (const n of names().sort(collator.compare)) {
        if (found && !found.results.has(n)) continue;
        const f = folderOf(n);
        if (!groups.has(f)) groups.set(f, []);
        groups.get(f).push(n);
    }
    computeLinked();
    let html = '';
    if (found) {
        const total = names().length;
        const reading = !S.infoLoaded && S.index.size < total;
        html += `<div class="lk-search-status">${found.results.size
            ? `${plural(found.results.size, 'book', 'books')}${found.entries ? `, ${plural(found.entries, 'entry', 'entries')}` : ''}`
            : 'Nothing found'}${reading ? ` <span class="lk-faint">· reading books ${S.indexDone} of ${total}…</span>` : ''}
            <button type="button" class="lk-link" data-act="clear-search">Clear</button></div>`;
    } else {
        html += renderLinked();
        html += '<h4 class="lk-section">Folders</h4>';
    }
    const budget = { left: HIT_LIMIT_TOTAL };
    for (const [folder, books] of groups) {
        if (found && !books.length) continue;
        if (folder === UNFILED && !books.length) continue;
        if (folder === UNFILED) html += '<div class="lk-divider"></div>';
        const open = !!found || ws().openFolders.includes(folder);
        const label = folder === UNFILED ? 'Unfiled' : folder;
        html += `<div class="lk-folder${open ? ' is-open' : ''}" data-folder="${esc(folder)}">
            <div class="lk-folder-head">
                <button type="button" class="lk-row lk-folder-row" data-act="folder" aria-expanded="${open}">
                    <i class="fa-solid fa-chevron-right lk-chev"></i><i class="fa-solid ${folder === UNFILED ? 'fa-inbox' : 'fa-folder'} lk-folder-icon"></i>
                    <span class="lk-grow">${esc(label)}</span><small>${books.length}</small>
                </button>
                <button type="button" class="lk-icon-btn lk-small" data-act="folder-menu" aria-label="Folder actions for ${esc(label)}" title="Folder actions"><i class="fa-solid fa-ellipsis"></i></button>
            </div>
            ${open ? `<div class="lk-books">${books.map(n => renderBookRow(n, found?.results.get(n), found?.terms, budget)).join('') || '<span class="lk-hint">Empty folder. Drag a book here.</span>'}</div>` : ''}
        </div>`;
    }
    if (!found && !S.infoLoaded && S.infoLoading) html += '<span class="lk-hint lk-loading"><i class="fa-solid fa-spinner fa-spin"></i> Reading folders…</span>';
    if (!found) html += '<button type="button" class="lk-row lk-faint-row" data-act="new-folder"><i class="fa-solid fa-folder-plus"></i><span>New folder</span></button>';
    // 2.4.2: a filter you're typing in keeps its place through a redraw
    const typing = tree.contains(document.activeElement) && document.activeElement.matches('.lk-entry-search') ? document.activeElement : null;
    const caret = typing ? [typing.selectionStart, typing.selectionEnd] : null;
    tree.innerHTML = html;
    if (typing) { const again = tree.querySelector('.lk-entry-search'); again?.focus(); again?.setSelectionRange?.(...caret); }
    S.root.querySelector('.lk-side').scrollTop = scroll;
}

const LINK_GROUPS = [
    ['char', 'Character', 'fa-user'],
    ['chat', 'Chat', 'fa-comments'],
    ['persona', 'Persona', 'fa-id-badge'],
    ['global', 'Global', 'fa-globe'],
];

/** Fills S.linked (book -> what it is linked to right now). */
function computeLinked() {
    S.linked = new Map();
    S.linkGroups = null;
    let cur = null;
    try { cur = D?.currentLinks?.() ?? null; } catch (err) { console.warn(LOG, err); }
    try { S.linkSig = JSON.stringify(cur); } catch { S.linkSig = ''; }
    if (!cur) return;
    S.linkGroups = cur;
    for (const [type, label] of LINK_GROUPS) {
        for (const l of cur[type] ?? []) {
            if (!S.linked.has(l.book)) S.linked.set(l.book, []);
            S.linked.get(l.book).push(type === 'char' ? `Character: ${l.label}` : type === 'persona' ? `Persona: ${l.label}` : label === 'Chat' ? 'This chat' : 'Global');
        }
    }
}

/** "Linked now": the books the current character, chat and persona use, above the folders. */
function renderLinked() {
    const cur = S.linkGroups;
    if (!cur) return '';
    const open = !ws().linkedClosed;
    const total = new Set(LINK_GROUPS.flatMap(([t]) => (cur[t] ?? []).map(l => l.book))).size;
    let html = `<div class="lk-linked${open ? ' is-open' : ''}">
        <button type="button" class="lk-section lk-linked-head" data-act="linked-toggle" aria-expanded="${open}">
            <i class="fa-solid fa-chevron-right lk-chev"></i><span class="lk-grow">Linked now</span><small>${total}</small>
        </button>`;
    if (open) {
        html += '<div class="lk-linked-body">';
        for (const [type, label, icon] of LINK_GROUPS) {
            const list = (cur[type] ?? []);
            if (type === 'global' && !list.length) continue;
            html += `<div class="lk-linked-group"><span class="lk-linked-label"><i class="fa-solid ${icon}"></i>${label}</span>`;
            if (!list.length) {
                html += `<span class="lk-linked-none">${type === 'char' ? 'No character open, or no book linked' : 'None'}</span>`;
            }
            for (const l of list) {
                const missing = !world_names.includes(l.book);
                const sub = type === 'char' ? l.label : type === 'persona' ? l.label : '';
                html += `<button type="button" class="lk-row lk-linked-row${l.book === S.book ? ' is-current' : ''}" data-act="open-linked" data-link-book="${esc(l.book)}"${missing ? ' disabled title="This book no longer exists"' : ''}>
                    <i class="fa-solid fa-book lk-book-icon"></i>
                    <span class="lk-grow lk-ellipsis">${esc(l.book)}${missing ? ' <span class="lk-faint">(missing)</span>' : ''}</span>
                    ${sub ? `<small class="lk-ellipsis">${esc(sub)}</small>` : ''}
                </button>`;
            }
            html += '</div>';
        }
        html += '</div>';
    }
    return html + '</div>';
}

function renderHits(name, result, terms, budget) {
    const hits = result.hits;
    if (!hits.length) return '';
    const shown = hits.slice(0, Math.max(0, Math.min(HIT_LIMIT_PER_BOOK, budget.left)));
    budget.left -= shown.length;
    return `<div class="lk-hits">
        ${shown.map(h => `<button type="button" class="lk-hit" data-act="hit" data-uid="${h.uid}">
            <span class="lk-hit-title"><span class="lk-dot lk-dot-${h.off ? 'off' : h.always ? 'always' : 'on'}"></span><span class="lk-ellipsis">${esc(h.title)}</span></span>
            <span class="lk-hit-snip">${snippet(h, terms)}</span>
        </button>`).join('')}
        ${hits.length > shown.length ? `<button type="button" class="lk-link lk-hit-more" data-act="hit-more">Show all ${hits.length} in this book</button>` : ''}
    </div>`;
}

function linkMark(name) {
    const why = S.linked.get(name);
    if (!why?.length) return '';
    return `<i class="fa-solid fa-circle-check lk-link-mark" title="Linked now — ${esc(why.join(', '))}" aria-label="Linked now"></i>`;
}

function renderBookRow(name, result = null, terms = null, budget = null) {
    const open = name === S.book;
    const count = result && !open ? (result.hits.length ? `${result.hits.length} found` : undefined) : S.info.get(name)?.count;
    let html = `<div class="lk-bookwrap${open ? ' is-open' : ''}" data-book="${esc(name)}">
        <div class="lk-book-head">
            <button type="button" class="lk-row lk-book-row" data-act="book" aria-expanded="${open}">
                <span class="lk-grip" title="Drag to a folder" aria-hidden="true"><i class="fa-solid fa-grip-vertical"></i></span>
                <i class="fa-solid fa-chevron-right lk-chev"></i><i class="fa-solid fa-book lk-book-icon"></i>
                <span class="lk-grow lk-ellipsis">${esc(name)}</span>${linkMark(name)}${count !== undefined ? `<small>${count}</small>` : ''}
            </button>
            ${open ? '<button type="button" class="lk-icon-btn lk-small lk-info-btn" data-act="book-info" aria-label="Book page: information and all entries" title="Book page (all entries)"><i class="fa-solid fa-circle-info"></i></button>' : ''}
        </div>`;
    if (open && S.data) {
        const list = visibleEntries();
        html += `<div class="lk-entries">
            <div class="lk-entry-tools">
                <label class="lk-search lk-search-sm"><i class="fa-solid fa-magnifying-glass"></i><input type="search" class="lk-entry-search" value="${esc(S.q)}" placeholder="Filter entries" aria-label="Filter entries"></label>
                <button type="button" class="lk-btn lk-btn-sm" data-act="cycle-view" title="Show which entries">${VIEWS[S.view]}</button>
                <button type="button" class="lk-btn lk-btn-sm" data-act="cycle-sort" title="Sort entries"><i class="fa-solid fa-arrow-down-wide-short"></i>${SORTS[sortIndex()]}</button>
                <button type="button" class="lk-icon-btn lk-primary lk-small" data-act="new-entry" aria-label="New entry" title="New entry"><i class="fa-solid fa-plus"></i></button>
                ${viewChip()}
            </div>
            ${list.map(renderEntryRow).join('') || '<span class="lk-hint">No entries match.</span>'}
        </div>`;
    } else if (result && terms) {
        html += renderHits(name, result, terms, budget);
    }
    return html + '</div>';
}

function renderEntryRow(e) {
    const cur = Number(e.uid) === S.sel;
    const state = e.disable ? 'off' : (e.constant ? 'always' : 'on');
    const t = tokenCount(e.content);
    return `<button type="button" class="lk-entry${cur ? ' is-current' : ''}${e.disable ? ' is-off' : ''}" data-act="entry" data-uid="${e.uid}" aria-current="${cur}">
        <span class="lk-grip" title="Drag to reorder, or onto another book to move it" aria-hidden="true"><i class="fa-solid fa-grip-vertical"></i></span>
        <span class="lk-dot lk-dot-${state}" title="${state === 'off' ? 'Off' : state === 'always' ? 'Always on' : 'On'}"></span>
        <span class="lk-grow lk-ellipsis lk-entry-title">${esc(entryTitle(e))}</span>
        ${e.constant ? '<i class="fa-solid fa-thumbtack lk-pin" title="Always on"></i>' : ''}
        <small>${t ?? ''}</small>
    </button>`;
}

/** 2.4.2: just the open book's entry rows (the filter used to redraw every folder, book and row) */
function renderEntryList() {
    const box = S.root?.querySelector('.lk-bookwrap.is-open .lk-entries');
    if (!box || !S.data) { renderTree(); return; }
    const tools = box.querySelector('.lk-entry-tools');
    while (tools?.nextSibling) tools.nextSibling.remove();
    const list = visibleEntries();
    tools.insertAdjacentHTML('afterend', list.map(renderEntryRow).join('') || '<span class="lk-hint">No entries match.</span>');
}
let filterTimer = null;
function queueEntryFilter() {
    clearTimeout(filterTimer);
    filterTimer = setTimeout(() => { renderEntryList(); renderOverviewList(); }, 120);
}

function updateEntryRow(e) {
    const row = S.root?.querySelector(`.lk-entry[data-uid="${e.uid}"]`);
    if (!row) return;
    row.outerHTML = renderEntryRow(e);
}

function bookStats() {
    const entries = Object.values(S.data?.entries ?? {});
    let tokens = 0, counted = true;
    for (const e of entries) {
        const t = tokenCount(e.content);
        if (t === undefined) counted = false; else tokens += t;
    }
    return {
        count: entries.length,
        tokens: counted ? tokens : null,
        always: entries.filter(e => e.constant && !e.disable).length,
        off: entries.filter(e => e.disable).length,
    };
}

/** True when Living World is installed and the open book holds its event entries ("Event · …"). */
function hasLivingWorldEvents() {
    if (typeof window.LivingWorld?.editBook !== 'function' || !S.data?.entries) return false;
    return Object.values(S.data.entries).some(e => /^\s*event\s*[·•|]/i.test(e?.comment ?? ''));
}

function renderBookHeader() {
    const el = S.root?.querySelector('.lk-book');
    if (!el) return;
    if (!S.book || !S.data) {
        el.innerHTML = `<div class="lk-empty-book"><span class="lk-brand-title">Pick a lorebook</span><p>Open a folder on the left and click a book to see its entries.</p></div>`;
        return;
    }
    const st = bookStats();
    const folder = folderOf(S.book);
    const notes = String(S.data.metadata?.notes ?? '');
    let links = [];
    try { links = D.describeLinks(S.book) ?? []; } catch { /* ignore */ }
    const linkText = links.map(l => l.label).join(', ');
    el.innerHTML = `
        <div class="lk-book-info">
            <span class="lk-folder-label"><i class="fa-solid ${folder ? 'fa-folder' : 'fa-inbox'}"></i>${esc(folder || 'Unfiled')}</span>
            <h1 class="lk-book-title">${esc(S.book)}</h1>
            ${S.editNotes
                ? `<textarea class="lk-notes-edit" rows="3" placeholder="What this book is for" aria-label="Book notes">${esc(notes)}</textarea>
                   <div class="lk-inline-actions"><button type="button" class="lk-btn lk-btn-sm lk-primary" data-act="notes-done">Done</button></div>`
                : `<p class="lk-notes">${notes ? esc(notes) : '<span class="lk-faint">No notes yet.</span>'} <button type="button" class="lk-link" data-act="notes-edit">${notes ? 'Edit notes' : 'Add notes'}</button></p>`}
            <div class="lk-chips">
                <span class="lk-chip">${plural(st.count, 'entry', 'entries')}</span>
                <span class="lk-chip">${st.tokens === null ? 'Counting tokens…' : `≈ ${st.tokens.toLocaleString()} tokens`}</span>
                ${st.always ? `<span class="lk-chip">${st.always} always on</span>` : ''}
                ${st.off ? `<span class="lk-chip">${st.off} switched off</span>` : ''}
                <span class="lk-chip" title="${esc(linkText || 'Not linked to a character, persona, chat or global selection')}">${links.length ? `Used by ${plural(links.length, 'link', 'links')}` : 'Not linked'}</span>
                <span class="lk-status">${esc(S.status)}</span>
            </div>
        </div>
        <div class="lk-book-actions">
            <button type="button" class="lk-btn" data-act="rename-book">Rename</button>
            <button type="button" class="lk-btn" data-act="move-book">Move to folder</button>
            <button type="button" class="lk-btn" data-act="export-book">Export</button>
            ${hasLivingWorldEvents() ? '<button type="button" class="lk-btn" data-act="lw-book" title="Living World settings for this book\'s off-screen events"><i class="fa-solid fa-earth-europe"></i> Living World</button>' : ''}
            <button type="button" class="lk-icon-btn" data-act="book-menu" aria-label="More book actions" title="More"><i class="fa-solid fa-ellipsis"></i></button>
        </div>`;
}

function numVal(v) {
    return v === null || v === undefined ? '' : String(v);
}

function check(field, label, on) {
    return `<label class="lk-check"><input type="checkbox" data-f="${field}" ${on ? 'checked' : ''}> <span>${label}</span></label>`;
}

function chipsField(field, keys, placeholder) {
    return `<div class="lk-keys" data-keys="${field}">
        ${(keys ?? []).map((k, i) => `<span class="lk-key">${esc(k)}<button type="button" data-act="key-remove" data-field="${field}" data-i="${i}" aria-label="Remove ${esc(k)}">×</button></span>`).join('')}
        <input type="text" class="lk-key-input" data-key-input="${field}" placeholder="${placeholder}" aria-label="${placeholder}">
    </div>`;
}

function renderEditorMeta() {
    const e = currentEntry();
    const el = S.root?.querySelector('.lk-entry-meta');
    if (!e || !el) return;
    const t = tokenCount(e.content);
    el.innerHTML = `<span>${esc(SHORT_POS[e.position] ?? 'Before char')}${Number(e.position) === 4 ? ` · depth ${esc(e.depth)}` : ''}</span><span>Order ${esc(e.order)}</span><span>${t === undefined ? '…' : t.toLocaleString()} tokens</span><span>UID ${esc(e.uid)}</span>`;
}

function renderEditor() {
    const el = S.root?.querySelector('.lk-editor');
    if (!el) return;
    const e = currentEntry();
    S.root.classList.toggle('has-entry', !!e);
    if (!e) {
        if (S.book && S.data) renderOverview(el);
        else el.innerHTML = '';
        return;
    }
    const list = visibleEntries();
    const idx = list.findIndex(x => Number(x.uid) === S.sel);
    const pos = Number(e.position ?? 0);
    const cf = e.characterFilter ?? { isExclude: false, names: [], tags: [] };
    const c = ctx();
    const charName = file => c.characters.find(ch => String(ch.avatar).replace(/\.[^/.]+$/, '') === file)?.name ?? file;
    const tagName = id => (c.tags ?? []).find(t => t.id === id)?.name ?? id;
    const tri = (field, label) => `<label class="lk-field">${label}<select data-f="${field}" data-tri="1">
        <option value="" ${e[field] === null || e[field] === undefined ? 'selected' : ''}>Use global setting</option>
        <option value="true" ${e[field] === true ? 'selected' : ''}>Yes</option>
        <option value="false" ${e[field] === false ? 'selected' : ''}>No</option></select></label>`;
    const nullableNum = (field, label, ph = '') => `<label class="lk-field">${label}<input type="number" min="0" data-f="${field}" data-nullable="1" value="${numVal(e[field])}" placeholder="${ph}"></label>`;

    el.innerHTML = `
        <div class="lk-entry-top">
            <button type="button" class="lk-icon-btn lk-to-book" data-act="to-book" aria-label="Back to all entries" title="All entries in this book"><i class="fa-solid fa-list-ul"></i></button>
            <button type="button" class="lk-switch${e.disable ? '' : ' is-on'}" role="switch" aria-checked="${!e.disable}" data-act="toggle-entry" aria-label="Entry on or off" title="${e.disable ? 'Switched off' : 'On'}"><span></span></button>
            <textarea class="lk-title-input" data-f="comment" rows="1" placeholder="${esc(entryTitle(e))}" aria-label="Entry title">${esc(e.comment ?? '')}</textarea>
            <div class="lk-stepper">
                <span class="lk-faint">${idx >= 0 ? `${idx + 1} of ${list.length}` : ''}</span>
                <button type="button" class="lk-icon-btn" data-act="prev" aria-label="Previous entry" title="Previous entry"><i class="fa-solid fa-chevron-left"></i></button>
                <button type="button" class="lk-icon-btn" data-act="next" aria-label="Next entry" title="Next entry"><i class="fa-solid fa-chevron-right"></i></button>
            </div>
        </div>
        <div class="lk-entry-meta"></div>
        <div class="lk-edit-cols">
            <div class="lk-edit-main">
                <label class="lk-field lk-cap">Content<textarea class="lk-content" data-f="content" rows="16" spellcheck="true">${esc(e.content ?? '')}</textarea></label>
            </div>
            <div class="lk-edit-side">
                <div class="lk-field lk-cap">Keys${chipsField('key', e.key, 'Add a key')}</div>
                <div class="lk-field lk-cap">Also needs (optional)${chipsField('keysecondary', e.keysecondary, 'Secondary keys')}</div>
                <div class="lk-grid2">
                    <label class="lk-field">Position<select data-f="position" data-num="1">${POSITIONS.map(([v, l]) => `<option value="${v}" ${v === pos ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
                    ${pos === 4
                        ? `<label class="lk-field">Depth<input type="number" min="0" data-f="depth" data-num="1" value="${numVal(e.depth)}"></label>
                           <label class="lk-field">As<select data-f="role" data-num="1">${[[0, 'System'], [1, 'User'], [2, 'Assistant']].map(([v, l]) => `<option value="${v}" ${Number(e.role ?? 0) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>`
                        : ''}
                    ${pos === 7 ? `<label class="lk-field">Outlet name<input type="text" data-f="outletName" value="${esc(e.outletName ?? '')}"></label>` : ''}
                    <label class="lk-field">Order<input type="number" data-f="order" data-num="1" value="${numVal(e.order)}"></label>
                    <label class="lk-field">Chance %<input type="number" min="0" max="100" data-f="probability" data-num="1" value="${numVal(e.useProbability === false ? 100 : e.probability ?? 100)}"></label>
                </div>
                <div class="lk-checks">
                    ${check('constant', 'Always on', e.constant)}
                    ${check('matchWholeWords', 'Whole words', e.matchWholeWords === true)}
                    ${check('caseSensitive', 'Case-sensitive', e.caseSensitive === true)}
                </div>
                <div class="lk-inline-actions">
                    <button type="button" class="lk-btn lk-btn-sm" data-act="dup-entry"><i class="fa-solid fa-clone"></i>Duplicate</button>
                    <button type="button" class="lk-btn lk-btn-sm" data-act="move-entry"><i class="fa-solid fa-right-left"></i>Move to book…</button>
                    <button type="button" class="lk-btn lk-btn-sm lk-danger" data-act="delete-entry"><i class="fa-solid fa-trash-can"></i>Delete</button>
                </div>
            </div>
        </div>
        <div class="lk-adv${S.adv ? ' is-open' : ''}">
            <button type="button" class="lk-adv-toggle" data-act="adv" aria-expanded="${S.adv}"><i class="fa-solid fa-chevron-right lk-chev"></i>Advanced <span class="lk-faint">groups, timing, recursion, filters</span></button>
            ${S.adv ? `<div class="lk-adv-body">
                <div class="lk-group"><h4>Secondary keys</h4><div class="lk-grid">
                    <label class="lk-field">Match when<select data-f="selectiveLogic" data-num="1">${LOGIC.map(([v, l]) => `<option value="${v}" ${Number(e.selectiveLogic ?? 0) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
                </div></div>
                <div class="lk-group"><h4>Inclusion group</h4><div class="lk-grid">
                    <label class="lk-field">Group name<input type="text" data-f="group" value="${esc(e.group ?? '')}" placeholder="None"></label>
                    <label class="lk-field">Group weight<input type="number" min="1" data-f="groupWeight" data-num="1" value="${numVal(e.groupWeight ?? 100)}"></label>
                    ${tri('useGroupScoring', 'Group scoring')}
                </div><div class="lk-checks">${check('groupOverride', 'Prioritize in group', e.groupOverride)}</div></div>
                <div class="lk-group"><h4>Timing</h4><div class="lk-grid">
                    ${nullableNum('sticky', 'Sticky (messages)', 'Off')}
                    ${nullableNum('cooldown', 'Cooldown (messages)', 'Off')}
                    ${nullableNum('delay', 'Delay (messages)', 'Off')}
                </div></div>
                <div class="lk-group"><h4>Scanning and recursion</h4><div class="lk-grid">
                    ${nullableNum('scanDepth', 'Scan depth', 'Global')}
                    <label class="lk-field">Only during recursion, from level<input type="number" min="0" data-f="delayUntilRecursion" data-num="1" value="${numVal(Number(e.delayUntilRecursion === true ? 1 : e.delayUntilRecursion || 0))}" placeholder="0 = off"></label>
                    ${tri('caseSensitive', 'Case-sensitive')}
                    ${tri('matchWholeWords', 'Whole words')}
                </div><div class="lk-checks">
                    ${check('excludeRecursion', 'Can’t be triggered by other entries', e.excludeRecursion)}
                    ${check('preventRecursion', 'Won’t trigger other entries', e.preventRecursion)}
                    ${check('ignoreBudget', 'Ignore the token budget', e.ignoreBudget)}
                    ${check('vectorized', 'Vectorized', e.vectorized)}
                    ${MATCH_ALSO.map(([f, l]) => check(f, l, e[f])).join('')}
                </div></div>
                <div class="lk-group"><h4>Filters</h4>
                    <div class="lk-field">Only for these characters and tags
                        <div class="lk-keys">
                            ${(cf.names ?? []).map((n, i) => `<span class="lk-key">${esc(charName(n))}<button type="button" data-act="cf-remove" data-kind="names" data-i="${i}" aria-label="Remove">×</button></span>`).join('')}
                            ${(cf.tags ?? []).map((t, i) => `<span class="lk-key lk-key-tag"><i class="fa-solid fa-tag"></i>${esc(tagName(t))}<button type="button" data-act="cf-remove" data-kind="tags" data-i="${i}" aria-label="Remove">×</button></span>`).join('')}
                            <select class="lk-cf-add" aria-label="Add a character or tag"><option value="">Add…</option>
                                <optgroup label="Characters">${c.characters.map(ch => { const f = String(ch.avatar).replace(/\.[^/.]+$/, ''); return (cf.names ?? []).includes(f) ? '' : `<option value="c:${esc(f)}">${esc(ch.name)}</option>`; }).join('')}</optgroup>
                                <optgroup label="Tags">${(c.tags ?? []).map(t => (cf.tags ?? []).includes(t.id) ? '' : `<option value="t:${esc(t.id)}">${esc(t.name)}</option>`).join('')}</optgroup>
                            </select>
                        </div>
                    </div>
                    <div class="lk-checks"><label class="lk-check"><input type="checkbox" data-cf-exclude ${cf.isExclude ? 'checked' : ''}> <span>Exclude these instead</span></label></div>
                    <div class="lk-field">Triggers on <span class="lk-faint">(none ticked = all generation types)</span></div>
                    <div class="lk-checks">${TRIGGERS.map(([v, l]) => `<label class="lk-check"><input type="checkbox" data-trigger="${v}" ${(e.triggers ?? []).includes(v) ? 'checked' : ''}> <span>${l}</span></label>`).join('')}</div>
                </div>
                <div class="lk-group"><h4>Other</h4><div class="lk-grid">
                    <label class="lk-field">Automation ID<input type="text" data-f="automationId" value="${esc(e.automationId ?? '')}" placeholder="None"></label>
                    ${pos === 7 ? '' : `<label class="lk-field">Outlet name<input type="text" data-f="outletName" value="${esc(e.outletName ?? '')}" placeholder="None"></label>`}
                </div></div>
            </div>` : ''}
        </div>`;
    renderEditorMeta();
    fitTitle();
    requestAnimationFrame(() => fitTitle());
}


// ───────────────────────────── book page (all entries) ─────────────────────────────

function keysText(list) {
    return (list ?? []).filter(Boolean).join(', ');
}

function parseKeys(raw) {
    const out = [];
    for (const k of String(raw ?? '').split(',').map(x => x.trim()).filter(Boolean)) if (!out.includes(k)) out.push(k);
    return out;
}

function renderOverview(el) {
    const list = visibleEntries();
    el.innerHTML = `
        <div class="lk-ov">
            <div class="lk-ov-head">
                <h2 class="lk-ov-title">Entries <span class="lk-faint lk-ov-count"></span></h2>
                <div class="lk-ov-tools">
                    <label class="lk-search lk-search-sm"><i class="fa-solid fa-magnifying-glass"></i><input type="search" class="lk-ov-search" value="${esc(S.q)}" placeholder="Filter entries" aria-label="Filter entries"></label>
                    <button type="button" class="lk-btn lk-btn-sm" data-act="cycle-view" title="Show which entries">${VIEWS[S.view]}</button>
                    <button type="button" class="lk-btn lk-btn-sm" data-act="cycle-sort" title="Sort entries"><i class="fa-solid fa-arrow-down-wide-short"></i>${SORTS[sortIndex()]}</button>
                    <button type="button" class="lk-btn lk-btn-sm" data-act="ov-all" data-on="1" title="Switch on every entry shown"><i class="fa-solid fa-toggle-on"></i>All on</button>
                    <button type="button" class="lk-btn lk-btn-sm" data-act="ov-all" data-on="0" title="Switch off every entry shown"><i class="fa-solid fa-toggle-off"></i>All off</button>
                    <button type="button" class="lk-btn lk-btn-sm lk-primary" data-act="new-entry"><i class="fa-solid fa-plus"></i>New entry</button>
                </div>
            </div>
            <div class="lk-ov-fbar"></div>
            <div class="lk-ov-list" role="list"></div>
        </div>`;
    renderOverviewList(list);
}

function renderOverviewList(list = visibleEntries()) {
    const box = S.root?.querySelector('.lk-ov-list');
    if (!box) return;
    const total = Object.keys(S.data?.entries ?? {}).length;
    const fbar = S.root.querySelector('.lk-ov-fbar');
    if (fbar) fbar.innerHTML = viewChip();
    const count = S.root.querySelector('.lk-ov-count');
    if (count) count.textContent = list.length === total ? plural(total, 'entry', 'entries') : `${list.length} of ${total}`;
    box.innerHTML = list.map(renderOvRow).join('') || '<span class="lk-hint">No entries match.</span>';
}

function renderOvRow(e) {
    const uid = Number(e.uid);
    const t = tokenCount(e.content);
    const on = !e.disable;
    const editing = S.ovEdit === uid;
    const sw = `<button type="button" class="lk-switch lk-switch-sm${on ? ' is-on' : ''}" role="switch" aria-checked="${on}" data-act="ov-toggle" data-uid="${uid}" aria-label="${on ? 'Switch off' : 'Switch on'} ${esc(entryTitle(e))}" title="${on ? 'On' : 'Switched off'}"><span></span></button>`;
    const pin = `<button type="button" class="lk-icon-btn lk-small lk-ov-pin${e.constant ? ' is-on' : ''}" data-act="ov-const" data-uid="${uid}" aria-pressed="${!!e.constant}" aria-label="Always on" title="${e.constant ? 'Always on (click to make it keyword-triggered)' : 'Keyword-triggered (click to make it always on)'}"><i class="fa-solid fa-thumbtack"></i></button>`;
    if (editing) {
        return `<div class="lk-ov-row is-editing${on ? '' : ' is-off'}" role="listitem" data-uid="${uid}">
            ${sw}
            <div class="lk-ov-edit">
                <label class="lk-field"><span>Title</span><input type="text" class="lk-ov-input" data-ov="comment" data-uid="${uid}" value="${esc(e.comment ?? '')}" placeholder="${esc(entryTitle(e))}"></label>
                <label class="lk-field"><span>Keys <span class="lk-faint">(comma-separated)</span></span><input type="text" class="lk-ov-input" data-ov="key" data-uid="${uid}" value="${esc(keysText(e.key))}" placeholder="No keys"></label>
                <label class="lk-field"><span>Also needs <span class="lk-faint">(optional)</span></span><input type="text" class="lk-ov-input" data-ov="keysecondary" data-uid="${uid}" value="${esc(keysText(e.keysecondary))}" placeholder="No secondary keys"></label>
            </div>
            <div class="lk-ov-side">
                ${pin}
                <button type="button" class="lk-btn lk-btn-sm lk-primary" data-act="ov-done" data-uid="${uid}">Done</button>
            </div>
        </div>`;
    }
    const keys = e.key ?? [];
    const sec = e.keysecondary ?? [];
    const keyHtml = e.constant
        ? '<span class="lk-faint">Always on</span>'
        : keys.length
            ? keys.slice(0, 8).map(k => `<span class="lk-ov-key">${esc(k)}</span>`).join('') + (keys.length > 8 ? `<span class="lk-faint">+${keys.length - 8}</span>` : '')
            : '<span class="lk-faint">No keys</span>';
    return `<div class="lk-ov-row${on ? '' : ' is-off'}" role="listitem" data-uid="${uid}">
        ${sw}
        <button type="button" class="lk-ov-name" data-act="entry" data-uid="${uid}" title="Open this entry">
            <span class="lk-ellipsis">${esc(entryTitle(e))}</span>
        </button>
        <div class="lk-ov-keys">${keyHtml}${sec.length && !e.constant ? `<span class="lk-faint lk-ov-sec" title="${esc(keysText(sec))}">+ needs ${sec.length}</span>` : ''}</div>
        <small class="lk-ov-tok">${t === undefined ? '' : `${t.toLocaleString()} t`}</small>
        <div class="lk-ov-side">
            ${pin}
            <button type="button" class="lk-icon-btn lk-small" data-act="ov-edit" data-uid="${uid}" aria-label="Edit title and keys of ${esc(entryTitle(e))}" title="Edit title and keys"><i class="fa-solid fa-pen"></i></button>
        </div>
    </div>`;
}

function updateOvRow(e) {
    const row = S.root?.querySelector(`.lk-ov-row[data-uid="${e.uid}"]`);
    if (row) row.outerHTML = renderOvRow(e);
}

/** Re-render the book page list if it is showing (after a filter, sort or view change). */
function refreshOverview() {
    if (S.root && S.book && S.data && currentEntry() === null) {
        if (S.root.querySelector('.lk-ov')) {
            const head = S.root.querySelector('.lk-ov-tools');
            if (head) {
                head.querySelector('[data-act="cycle-view"]').textContent = VIEWS[S.view];
                head.querySelector('[data-act="cycle-sort"]').innerHTML = `<i class="fa-solid fa-arrow-down-wide-short"></i>${SORTS[sortIndex()]}`;
            }
            renderOverviewList();
        } else renderEditor();
    }
}

function ovEntry(btn) {
    const uid = Number(btn?.dataset?.uid);
    return Number.isFinite(uid) ? S.data?.entries?.[uid] ?? null : null;
}

function ovFieldChanged(e, field) {
    scheduleSave();
    updateEntryRow(e);
    if (field === 'disable' || field === 'constant') renderBookHeaderSoon();
}

// ───────────────────────────── editing ─────────────────────────────

function afterEntryChange(e, field) {
    scheduleSave();
    if (['comment', 'disable', 'constant', 'key'].includes(field)) {
        updateEntryRow(e);
        if (field === 'comment' || field === 'key') {
            const title = S.root.querySelector('.lk-title-input');
            if (title) title.placeholder = entryTitle(e);
        }
    }
    if (['position', 'order', 'depth', 'disable', 'constant'].includes(field)) {
        renderEditorMeta();
        renderBookHeaderSoon();
    }
}

let headerTimer = null;
function renderBookHeaderSoon() {
    clearTimeout(headerTimer);
    headerTimer = setTimeout(() => {
        // keep the notes box if it is being edited
        if (!S.editNotes) renderBookHeader();
    }, 300);
}

let tokenTimer = null;
function onInput(ev) {
    const t = ev.target;
    if (t.classList.contains('lk-entry-search') || t.classList.contains('lk-ov-search')) {
        S.q = t.value;
        // the other filter box shows the same words
        for (const other of S.root.querySelectorAll('.lk-entry-search, .lk-ov-search')) if (other !== t) other.value = t.value;
        queueEntryFilter();
        return;
    }
    if (t.classList.contains('lk-ov-input') && t.dataset.ov === 'comment') {
        const e = ovEntry(t);
        if (!e) return;
        e.comment = t.value;
        ovFieldChanged(e, 'comment');
        return;
    }
    if (t.classList.contains('lk-notes-edit')) {
        S.data.metadata ??= {};
        S.data.metadata.notes = t.value;
        scheduleSave();
        return;
    }
    if (t.classList.contains('lk-title-input')) {
        if (/[\r\n]/.test(t.value)) t.value = t.value.replace(/[\r\n]+/g, ' ');
        fitTitle(t);
    }
    const field = t.dataset?.f;
    const e = currentEntry();
    if (!field || !e || t.type === 'checkbox' || t.tagName === 'SELECT') return;
    if (t.dataset.nullable) e[field] = t.value === '' ? null : Number(t.value);
    else if (t.dataset.num) {
        if (t.value === '') return;
        e[field] = Number(t.value);
        if (field === 'probability') e.useProbability = true;
    } else e[field] = t.value;
    if (field === 'content') {
        clearTimeout(tokenTimer);
        tokenTimer = setTimeout(async () => {
            await countTokens(e.content);
            if (currentEntry() === e) {
                renderEditorMeta();
                updateEntryRow(e);
                renderBookHeaderSoon();
            }
        }, 900);
    }
    afterEntryChange(e, field);
}

function onChange(ev) {
    const t = ev.target;
    if (t.classList?.contains('lk-ov-input') && (t.dataset.ov === 'key' || t.dataset.ov === 'keysecondary')) {
        const oe = ovEntry(t);
        if (!oe) return;
        oe[t.dataset.ov] = parseKeys(t.value);
        t.value = keysText(oe[t.dataset.ov]);
        ovFieldChanged(oe, t.dataset.ov);
        return;
    }
    const e = currentEntry();
    if (!e) return;
    if (t.classList.contains('lk-cf-add')) {
        const v = t.value;
        if (!v) return;
        e.characterFilter ??= { isExclude: false, names: [], tags: [] };
        e.characterFilter.names ??= [];
        e.characterFilter.tags ??= [];
        if (v.startsWith('c:')) e.characterFilter.names.push(v.slice(2));
        else e.characterFilter.tags.push(v.slice(2));
        scheduleSave();
        renderEditor();
        return;
    }
    if (t.dataset.cfExclude !== undefined) {
        e.characterFilter ??= { isExclude: false, names: [], tags: [] };
        e.characterFilter.isExclude = t.checked;
        scheduleSave();
        return;
    }
    if (t.dataset.trigger) {
        const set = new Set(e.triggers ?? []);
        t.checked ? set.add(t.dataset.trigger) : set.delete(t.dataset.trigger);
        e.triggers = TRIGGERS.map(([v]) => v).filter(v => set.has(v));
        scheduleSave();
        return;
    }
    const field = t.dataset?.f;
    if (!field) return;
    if (t.type === 'checkbox') {
        // Whole words / case-sensitive: ticked = yes, unticked = follow the global setting.
        e[field] = ['matchWholeWords', 'caseSensitive'].includes(field) ? (t.checked ? true : null) : t.checked;
        if (field === 'constant' || field.startsWith('match') || field === 'caseSensitive') renderEditor();
    } else if (t.tagName === 'SELECT') {
        if (t.dataset.tri) e[field] = t.value === '' ? null : t.value === 'true';
        else e[field] = t.dataset.num ? Number(t.value) : t.value;
        if (field === 'position' || t.dataset.tri) renderEditor();
    } else return; // text inputs are handled on input
    afterEntryChange(e, field);
}

function addKeys(field, raw) {
    const e = currentEntry();
    if (!e) return false;
    const parts = String(raw).split(',').map(s => s.trim()).filter(Boolean);
    if (!parts.length) return false;
    e[field] = [...(e[field] ?? [])];
    for (const p of parts) if (!e[field].includes(p)) e[field].push(p);
    afterEntryChange(e, field);
    return true;
}

function rerenderKeys(field) {
    const e = currentEntry();
    const box = S.root.querySelector(`.lk-keys[data-keys="${field}"]`);
    if (!box || !e) return;
    const placeholder = field === 'key' ? 'Add a key' : 'Secondary keys';
    box.outerHTML = chipsField(field, e[field], placeholder);
    S.root.querySelector(`[data-key-input="${field}"]`)?.focus();
}

/** The entry title is a one-line textarea so long titles wrap instead of running off screen. */
function fitTitle(t = S.root?.querySelector('.lk-title-input')) {
    if (!t) return;
    t.style.height = 'auto';
    t.style.height = `${t.scrollHeight + 2}px`;
}

function onFieldKey(ev) {
    const t = ev.target;
    if (t.classList?.contains('lk-title-input') && ev.key === 'Enter') {
        ev.preventDefault();
        t.blur();
        return;
    }
    if (t.classList?.contains('lk-ov-input') && ev.key === 'Enter') {
        ev.preventDefault();
        t.dispatchEvent(new Event('change', { bubbles: true }));
        const e = ovEntry(t);
        S.ovEdit = null;
        if (e) updateOvRow(e);
        return;
    }
    const field = t.dataset?.keyInput;
    if (!field) return;
    if (ev.key === 'Enter' || ev.key === ',') {
        ev.preventDefault();
        if (addKeys(field, t.value)) rerenderKeys(field);
    } else if (ev.key === 'Backspace' && !t.value) {
        const e = currentEntry();
        if (e?.[field]?.length) {
            e[field] = e[field].slice(0, -1);
            afterEntryChange(e, field);
            rerenderKeys(field);
        }
    }
}

function onBlur(ev) {
    const t = ev.target;
    const field = t.dataset?.keyInput;
    if (field && t.value.trim() && addKeys(field, t.value)) {
        t.value = '';
        setTimeout(() => rerenderKeys(field), 0);
    }
}

// ───────────────────────────── actions ─────────────────────────────

async function onClick(ev) {
    const btn = ev.target.closest('[data-act]');
    if (!btn || !S.root.contains(btn)) {
        if (!ev.target.closest('.lk-menu')) closeMenu();
        return;
    }
    const act = btn.dataset.act;
    if (act !== 'menu-item') closeMenu();
    try {
        await ACTIONS[act]?.(btn, ev);
    } catch (err) {
        console.error(LOG, act, err);
        toastr.error(esc(err?.message ?? err), 'Lorekeeper');
    }
}

const bookOf = btn => btn.closest('[data-book]')?.dataset.book;
const folderOfBtn = btn => btn.closest('[data-folder]')?.dataset.folder ?? UNFILED;

async function selectEntry(uid) {
    S.ovEdit = null;
    S.sel = uid;
    S.editNotes = false;
    S.root.querySelectorAll('.lk-entry.is-current').forEach(r => { r.classList.remove('is-current'); r.setAttribute('aria-current', 'false'); });
    const row = S.root.querySelector(`.lk-entry[data-uid="${uid}"]`);
    row?.classList.add('is-current');
    row?.setAttribute('aria-current', 'true');
    renderEditor();
    if (isNarrow()) setNarrowView('main');
    else S.root.querySelector('.lk-main').scrollTo?.({ top: 0 });
    row?.scrollIntoView?.({ block: 'nearest' });
}

async function saveOtherBook(name, mutate) {
    const data = await loadWorldInfo(name);
    if (!data) throw new Error(`Could not read ${name}`);
    mutate(data);
    await saveWorldInfo(name, data, true);
    remember(name, data);
    return data;
}

const ACTIONS = {
    close: () => closeWorkspace(),
    back: () => setNarrowView('list'),
    folder: btn => {
        const f = folderOfBtn(btn);
        const list = ws().openFolders;
        const i = list.indexOf(f);
        i === -1 ? list.push(f) : list.splice(i, 1);
        D.save();
        renderTree();
    },
    book: async btn => {
        const name = bookOf(btn);
        if (name === S.book) {
            await openBook(null);
            return;
        }
        await openBook(name);
    },
    'linked-toggle': () => {
        ws().linkedClosed = !ws().linkedClosed;
        D.save();
        renderTree();
    },
    'open-linked': async btn => {
        const name = btn.dataset.linkBook;
        if (!name || !world_names.includes(name)) return;
        if (name === S.book) {
            S.root.querySelector(`.lk-folder .lk-bookwrap[data-book="${CSS.escape(name)}"]`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
            return;
        }
        await openBook(name, { reveal: true });
    },
    'book-info': () => {
        S.sel = null;
        renderAll();
        setNarrowView('main');
    },
    entry: btn => selectEntry(Number(btn.dataset.uid)),
    hit: async btn => {
        const name = bookOf(btn);
        const uid = Number(btn.dataset.uid);
        if (name !== S.book) await openBook(name);
        renderTree();
        await selectEntry(uid);
    },
    'hit-more': async btn => {
        const name = bookOf(btn);
        if (name !== S.book) await openBook(name);
        renderTree();
        S.root.querySelector(`.lk-bookwrap[data-book="${CSS.escape(name)}"]`)?.scrollIntoView?.({ block: 'start' });
    },
    'clear-search': () => {
        S.bq = '';
        const box = S.root.querySelector('.lk-book-search');
        if (box) box.value = '';
        renderTree();
    },
    'cycle-view': () => {
        S.view = (S.view + 1) % VIEWS.length;
        renderTree();
        refreshOverview();
    },
    'clear-view': () => {
        S.view = 0;
        renderTree();
        refreshOverview();
    },
    'cycle-sort': () => {
        ws().sort = (sortIndex() + 1) % SORTS.length;
        D.save();
        renderTree();
        refreshOverview();
    },
    'to-book': () => {
        S.sel = null;
        S.ovEdit = null;
        S.root.querySelectorAll('.lk-entry.is-current').forEach(r => { r.classList.remove('is-current'); r.setAttribute('aria-current', 'false'); });
        renderEditor();
        renderBookHeader();
        S.root.querySelector('.lk-main').scrollTo?.({ top: 0 });
    },
    'ov-toggle': btn => {
        const e = ovEntry(btn);
        if (!e) return;
        e.disable = !e.disable;
        if (VIEWS[S.view] === 'On' || VIEWS[S.view] === 'Off') renderOverviewList();
        else updateOvRow(e);
        ovFieldChanged(e, 'disable');
    },
    'ov-const': btn => {
        const e = ovEntry(btn);
        if (!e) return;
        e.constant = !e.constant;
        if (VIEWS[S.view] === 'Always on' || sortIndex() === 0) renderOverviewList();
        else updateOvRow(e);
        ovFieldChanged(e, 'constant');
    },
    'ov-edit': btn => {
        const e = ovEntry(btn);
        if (!e) return;
        const prev = S.ovEdit === null ? null : S.data.entries[S.ovEdit];
        S.ovEdit = Number(e.uid);
        if (prev) updateOvRow(prev);
        updateOvRow(e);
        S.root.querySelector(`.lk-ov-row[data-uid="${e.uid}"] .lk-ov-input`)?.focus();
    },
    'ov-done': btn => {
        const e = ovEntry(btn);
        // commit any key field still being typed in
        S.root.querySelectorAll(`.lk-ov-row[data-uid="${btn.dataset.uid}"] .lk-ov-input`).forEach(i => {
            if (i.dataset.ov !== 'comment' && e && keysText(e[i.dataset.ov]) !== keysText(parseKeys(i.value))) {
                e[i.dataset.ov] = parseKeys(i.value);
                ovFieldChanged(e, i.dataset.ov);
            }
        });
        S.ovEdit = null;
        if (e) updateOvRow(e);
    },
    'ov-all': async btn => {
        const on = btn.dataset.on === '1';
        const list = visibleEntries().filter(e => !!e.disable === on);
        if (!list.length) { toastr.info(`Every entry shown is already ${on ? 'on' : 'off'}.`, 'Lorekeeper'); return; }
        const ok = await ctx().Popup.show.confirm(`Switch ${on ? 'on' : 'off'} ${plural(list.length, 'entry', 'entries')}?`, S.q || VIEWS[S.view] !== 'All' ? 'Only the entries shown by the current filter are changed.' : 'This changes every entry in the book.');
        if (!ok) return;
        for (const e of list) e.disable = !on;
        scheduleSave();
        renderTree();
        renderOverviewList();
        renderBookHeaderSoon();
    },
    prev: () => step(-1),
    next: () => step(1),
    adv: () => {
        S.adv = !S.adv;
        renderEditor();
    },
    'toggle-entry': () => {
        const e = currentEntry();
        if (!e) return;
        e.disable = !e.disable;
        const sw = S.root.querySelector('.lk-switch');
        sw?.classList.toggle('is-on', !e.disable);
        sw?.setAttribute('aria-checked', String(!e.disable));
        afterEntryChange(e, 'disable');
    },
    'key-remove': btn => {
        const e = currentEntry();
        const field = btn.dataset.field;
        if (!e) return;
        e[field] = (e[field] ?? []).filter((_, i) => i !== Number(btn.dataset.i));
        afterEntryChange(e, field);
        rerenderKeys(field);
    },
    'cf-remove': btn => {
        const e = currentEntry();
        if (!e?.characterFilter) return;
        const kind = btn.dataset.kind;
        e.characterFilter[kind] = (e.characterFilter[kind] ?? []).filter((_, i) => i !== Number(btn.dataset.i));
        scheduleSave();
        renderEditor();
    },
    'new-entry': async () => {
        if (!S.data) return;
        const e = createWorldInfoEntry(S.book, S.data);
        if (!e) return;
        if (S.view !== 0 && VIEWS[S.view] !== 'On') S.view = 0;
        S.q = '';
        scheduleSave();
        renderTree();
        renderBookHeader();
        await selectEntry(Number(e.uid));
        S.root.querySelector('.lk-title-input')?.focus();
    },
    'dup-entry': async () => {
        const e = currentEntry();
        if (!e) return;
        const copy = createWorldInfoEntry(S.book, S.data);
        const uid = copy.uid;
        Object.assign(copy, structuredClone(e), { uid, comment: `${entryTitle(e)} (copy)` });
        scheduleSave();
        renderTree();
        renderBookHeader();
        await selectEntry(Number(uid));
    },
    'delete-entry': async () => {
        const e = currentEntry();
        if (!e) return;
        const list = visibleEntries();
        const i = list.findIndex(x => Number(x.uid) === S.sel);
        const nextUid = list[i + 1]?.uid ?? list[i - 1]?.uid ?? null;
        delete S.data.entries[e.uid];
        S.sel = nextUid === null ? null : Number(nextUid);
        S.dirty = true;
        await flushSave(); // the recycle bin keeps it, with an undo pop-up
        renderAll();
    },
    'move-entry': async btn => {
        const e = currentEntry();
        if (!e) return;
        const target = await pickFromList('Move this entry to which book?', names().filter(n => n !== S.book).sort(collator.compare), { groupBy: folderOf });
        if (!target) return;
        await moveEntryTo(Number(e.uid), target);
    },
    'notes-edit': () => {
        S.editNotes = true;
        renderBookHeader();
        S.root.querySelector('.lk-notes-edit')?.focus();
    },
    'notes-done': () => {
        S.editNotes = false;
        renderBookHeader();
    },
    'new-book': async (btn) => {
        const folder = btn.dataset.folder ?? (btn.closest('.lk-menu') ? MENU.folder : null);
        const c = ctx();
        const name = String(await c.Popup.show.input('New lorebook', 'Name:', getFreeWorldName?.('New lorebook') ?? '') ?? '').trim();
        if (!name) return;
        if (world_names.includes(name)) {
            toastr.warning('A lorebook with that name already exists.', 'Lorekeeper');
            return;
        }
        const ok = await createNewWorldInfo(name);
        if (!ok) return;
        if (folder) await saveOtherBook(name, d => { d.metadata ??= {}; d.metadata.folder = folder; });
        await openBook(name);
    },
    import: () => {
        document.getElementById('world_import_file')?.click();
    },
    sets: () => D.openLoreSets(),
    activation: () => openActivationSettings(),
    bulk: () => D.openBulkDelete(S.book),
    bin: () => D.openRecycleBin(),
    repair: () => D.repairLinks(),
    'new-folder': async () => {
        const name = String(await ctx().Popup.show.input('New folder', 'Folder name:', '') ?? '').trim();
        if (!name) return;
        if (!allFolders().includes(name)) ws().folders.push(name);
        if (!ws().openFolders.includes(name)) ws().openFolders.push(name);
        D.save();
        renderTree();
    },
    'folder-menu': btn => {
        const folder = folderOfBtn(btn);
        MENU.folder = folder;
        showMenu(btn, [
            { label: 'New book here', icon: 'fa-plus', run: async () => ACTIONS['new-book']({ dataset: { folder: folder || undefined }, closest: () => null }) },
            ...(folder === UNFILED ? [] : [
                { label: 'Rename folder', icon: 'fa-pen', run: () => renameFolder(folder) },
                { label: 'Remove folder (books become unfiled)', icon: 'fa-folder-minus', run: () => removeFolder(folder) },
            ]),
            { label: 'Auto-file rules…', icon: 'fa-wand-magic-sparkles', run: () => editAutoFileRules() },
        ]);
    },
    'rename-book': async () => {
        if (!S.book) return;
        await flushSave();
        S.renameFrom = S.book;
        // SillyTavern's own rename also updates every character, persona and global link.
        await showWorldEditor(S.book);
        document.getElementById('world_popup_name_button')?.click();
    },
    'move-book': async btn => {
        if (!S.book) return;
        const cur = folderOf(S.book);
        showMenu(btn, [
            ...allFolders().filter(f => f !== cur).map(f => ({ label: f, icon: 'fa-folder', run: () => moveBook(S.book, f) })),
            ...(cur ? [{ label: 'Unfiled', icon: 'fa-inbox', run: () => moveBook(S.book, UNFILED) }] : []),
            { label: 'New folder…', icon: 'fa-folder-plus', run: async () => {
                const name = String(await ctx().Popup.show.input('New folder', 'Folder name:', '') ?? '').trim();
                if (name) await moveBook(S.book, name);
            } },
        ]);
    },
    'lw-book': async () => {
        if (!S.book || typeof window.LivingWorld?.editBook !== 'function') return;
        await flushSave();
        await window.LivingWorld.editBook(S.book);
    },
    'export-book': async () => {
        if (!S.book) return;
        await flushSave();
        const data = await loadWorldInfo(S.book);
        const blob = new Blob([JSON.stringify(data, null, 4)], { type: 'application/json' });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = `${S.book}.json`;
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    },
    'book-menu': btn => {
        if (!S.book) return;
        const name = S.book;
        showMenu(btn, [
            { label: 'Duplicate book', icon: 'fa-clone', run: () => duplicateBook(name) },
            { label: 'Bulk delete entries', icon: 'fa-trash-can-arrow-up', run: () => D.openBulkDelete(name) },
            { label: 'Open in the classic editor', icon: 'fa-up-right-from-square', run: async () => {
                await closeWorkspace();
                const icon = document.querySelector('#WI-SP-button .drawer-toggle');
                if (icon && !document.getElementById('WorldInfo')?.classList.contains('openDrawer')) {
                    icon.dispatchEvent(new MouseEvent('click', { bubbles: true, altKey: true }));
                }
                await showWorldEditor(name);
            } },
            { label: 'Delete book', icon: 'fa-trash-can', danger: true, run: () => deleteBook(name) },
        ]);
    },
    'menu-item': btn => {
        const item = MENU.items[Number(btn.dataset.i)];
        closeMenu();
        return item?.run();
    },
};

async function moveEntryTo(uid, target) {
    const e = S.data?.entries?.[uid];
    if (!e || !target || target === S.book) return;
    await flushSave();
    const list = visibleEntries();
    const i = list.findIndex(x => Number(x.uid) === Number(uid));
    const ok = await moveWorldInfoEntry(S.book, target, uid);
    if (ok === false) return;
    toastr.success(`Moved “${esc(entryTitle(e))}” to ${esc(target)}.`, 'Lorekeeper');
    S.data = await loadWorldInfo(S.book);
    S.lastSaved = JSON.stringify(S.data);
    remember(S.book, S.data);
    try { remember(target, await loadWorldInfo(target)); } catch { /* counts refresh later */ }
    if (S.sel === Number(uid)) {
        const nextUid = list[i + 1]?.uid ?? list[i - 1]?.uid ?? null;
        S.sel = nextUid === null || !S.data.entries?.[nextUid] ? null : Number(nextUid);
    }
    renderAll();
}

/** Puts an entry before or after another, in the book's own order (SillyTavern's "Custom" order). */
function reorderEntry(uid, targetUid, after) {
    if (uid === targetUid || !S.data) return;
    const list = sortedEntries();
    const moving = list.find(x => Number(x.uid) === uid);
    if (!moving) return;
    const rest = list.filter(x => x !== moving);
    let at = rest.findIndex(x => Number(x.uid) === targetUid);
    if (at === -1) return;
    if (after) at += 1;
    rest.splice(at, 0, moving);
    rest.forEach((x, i) => { x.displayIndex = i; });
    if (sortIndex() !== CUSTOM_SORT) {
        ws().sort = CUSTOM_SORT;
        D.save();
        toastr.info('The list now uses your own order (Sort: Custom).', 'Lorekeeper', { timeOut: 4000 });
    }
    scheduleSave();
    renderTree();
}

function step(d) {
    const list = visibleEntries();
    if (!list.length) return;
    let i = list.findIndex(x => Number(x.uid) === S.sel);
    i = i === -1 ? 0 : (i + d + list.length) % list.length;
    selectEntry(Number(list[i].uid));
}

async function moveBook(name, folder) {
    if (name === S.book) {
        await flushSave();
        S.data.metadata ??= {};
        if (folder) S.data.metadata.folder = folder; else delete S.data.metadata.folder;
        S.dirty = true;
        await flushSave();
    } else {
        await saveOtherBook(name, d => {
            d.metadata ??= {};
            if (folder) d.metadata.folder = folder; else delete d.metadata.folder;
        });
    }
    S.info.set(name, { ...(S.info.get(name) ?? {}), folder });
    if (folder && !ws().openFolders.includes(folder)) ws().openFolders.push(folder);
    D.save();
    renderAll();
}

async function renameFolder(folder) {
    const name = String(await ctx().Popup.show.input('Rename folder', 'New name:', folder) ?? '').trim();
    if (!name || name === folder) return;
    await flushSave();
    const books = names().filter(n => folderOf(n) === folder);
    for (const b of books) {
        if (b === S.book) {
            S.data.metadata ??= {};
            S.data.metadata.folder = name;
            S.dirty = true;
            await flushSave();
        } else {
            await saveOtherBook(b, d => { d.metadata ??= {}; d.metadata.folder = name; });
        }
    }
    const f = ws().folders;
    const i = f.indexOf(folder);
    if (i !== -1) f.splice(i, 1, name);
    const o = ws().openFolders.indexOf(folder);
    if (o !== -1) ws().openFolders.splice(o, 1, name);
    D.save();
    renderAll();
}

async function removeFolder(folder) {
    const books = names().filter(n => folderOf(n) === folder);
    if (books.length) {
        const ok = await ctx().callGenericPopup(`Remove the folder “${esc(folder)}”? Its ${plural(books.length, 'book', 'books')} move to Unfiled. No books are deleted.`, ctx().POPUP_TYPE.CONFIRM);
        if (!ok) return;
    }
    for (const b of books) await moveBook(b, UNFILED);
    ws().folders = ws().folders.filter(f => f !== folder);
    D.save();
    renderAll();
}

async function duplicateBook(name) {
    await flushSave();
    const data = structuredClone(await loadWorldInfo(name));
    const newName = getFreeWorldName?.(name) ?? `${name} (copy)`;
    await saveWorldInfo(newName, data, true);
    await updateWorldInfoList();
    S.info.set(newName, infoFrom(data));
    toastr.success(`Made a copy: ${esc(newName)}`, 'Lorekeeper');
    await openBook(newName);
}

async function deleteBook(name) {
    let links = [];
    try { links = D.describeLinks(name) ?? []; } catch { /* ignore */ }
    const used = links.length ? `<p>It is used by: ${esc(links.map(l => l.label).join(', '))}.</p>` : '';
    const ok = await ctx().callGenericPopup(`<h3>Delete “${esc(name)}”?</h3>${used}<p>It goes to the recycle bin, so you can restore it later.</p>`, ctx().POPUP_TYPE.CONFIRM, '', { okButton: 'Delete' });
    if (!ok) return;
    await flushSave();
    if (name === S.book) { S.book = null; S.data = null; S.sel = null; }
    await D.deleteBook(name);
    S.info.delete(name);
    renderAll();
}

/** Small choose-one dialog with an optional filter. */
async function pickFromList(title, items, { groupBy = null } = {}) {
    const box = document.createElement('div');
    box.className = 'lk-picker';
    const groups = new Map();
    for (const it of items) {
        const g = groupBy ? (groupBy(it) || 'Unfiled') : '';
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(it);
    }
    box.innerHTML = `<h3>${esc(title)}</h3>
        <input type="search" class="text_pole lk-picker-filter" placeholder="Filter…">
        <div class="lk-picker-list">${[...groups].map(([g, list]) => `${g ? `<div class="lk-picker-group">${esc(g)}</div>` : ''}${list.map(it => `<label class="lk-picker-item"><input type="radio" name="lk-pick" value="${esc(it)}"> <span>${esc(it)}</span></label>`).join('')}`).join('')}</div>`;
    box.querySelector('.lk-picker-filter').addEventListener('input', ev => {
        const q = ev.target.value.toLowerCase();
        box.querySelectorAll('.lk-picker-item').forEach(el => { el.hidden = !!q && !el.textContent.toLowerCase().includes(q); });
    });
    const ok = await ctx().callGenericPopup(box, ctx().POPUP_TYPE.CONFIRM, '', { okButton: 'Move', wide: false });
    if (!ok) return null;
    return box.querySelector('input[name="lk-pick"]:checked')?.value ?? null;
}

// ───────────────────────────── drag and drop ─────────────────────────────
// Pointer events, so it works the same with a mouse, a pen or a finger.
// With a mouse the whole row can be dragged; on touch screens only the grip
// handle starts a drag, so scrolling the list still works.

/** @type {any} */
let DRAG = null;

function onPointerDown(ev) {
    if (ev.button !== 0 || DRAG) return;
    const row = ev.target.closest('.lk-entry, .lk-book-row');
    if (!row || !S.root.contains(row)) return;
    const touch = ev.pointerType !== 'mouse';
    if (touch && !ev.target.closest('.lk-grip')) return;
    const kind = row.classList.contains('lk-entry') ? 'entry' : 'book';
    DRAG = {
        row, kind, touch, id: ev.pointerId, x: ev.clientX, y: ev.clientY, active: false,
        book: row.closest('[data-book]')?.dataset.book ?? null,
        uid: kind === 'entry' ? Number(row.dataset.uid) : null,
        label: row.querySelector(kind === 'entry' ? '.lk-entry-title' : '.lk-ellipsis')?.textContent ?? '',
        target: null, scrollV: 0, raf: 0,
    };
    if (touch) ev.preventDefault();
    document.addEventListener('pointermove', onPointerMove, { passive: false });
    document.addEventListener('pointerup', onPointerUp);
    document.addEventListener('pointercancel', endDrag);
}

function startDrag() {
    DRAG.active = true;
    const ghost = document.createElement('div');
    ghost.className = 'lk-ghost';
    ghost.innerHTML = `<i class="fa-solid ${DRAG.kind === 'entry' ? 'fa-file-lines' : 'fa-book'}"></i><span>${esc(DRAG.label)}</span>`;
    S.root.append(ghost);
    DRAG.ghost = ghost;
    DRAG.row.classList.add('is-dragged');
    S.root.classList.add('lk-dragging');
    const loop = () => {
        if (!DRAG?.active) return;
        if (DRAG.scrollV) S.root.querySelector('.lk-side').scrollTop += DRAG.scrollV;
        DRAG.raf = requestAnimationFrame(loop);
    };
    DRAG.raf = requestAnimationFrame(loop);
}

function clearDropMarks() {
    S.root?.querySelectorAll('.lk-drop-before, .lk-drop-after, .lk-drop-into').forEach(el => el.classList.remove('lk-drop-before', 'lk-drop-after', 'lk-drop-into'));
}

function onPointerMove(ev) {
    if (!DRAG || ev.pointerId !== DRAG.id) return;
    if (!DRAG.active) {
        if (Math.hypot(ev.clientX - DRAG.x, ev.clientY - DRAG.y) < 6) return;
        startDrag();
    }
    ev.preventDefault();
    DRAG.ghost.style.transform = `translate(${ev.clientX + 14}px, ${ev.clientY + 10}px)`;
    // scroll the list when near its top or bottom edge
    const side = S.root.querySelector('.lk-side').getBoundingClientRect();
    const edge = 56;
    DRAG.scrollV = ev.clientY < side.top + edge ? -Math.ceil((side.top + edge - ev.clientY) / 5)
        : ev.clientY > side.bottom - edge ? Math.ceil((ev.clientY - (side.bottom - edge)) / 5) : 0;

    clearDropMarks();
    DRAG.target = null;
    const el = document.elementFromPoint(ev.clientX, ev.clientY);
    if (!el || !S.root.contains(el)) return;
    if (DRAG.kind === 'entry') {
        const overEntry = el.closest('.lk-entry');
        if (overEntry && overEntry.closest('[data-book]')?.dataset.book === DRAG.book) {
            const uid = Number(overEntry.dataset.uid);
            if (uid === DRAG.uid) return;
            const r = overEntry.getBoundingClientRect();
            const after = ev.clientY > r.top + r.height / 2;
            overEntry.classList.add(after ? 'lk-drop-after' : 'lk-drop-before');
            DRAG.target = { type: 'reorder', uid, after };
            return;
        }
        const head = el.closest('.lk-book-head');
        const book = head?.closest('[data-book]')?.dataset.book;
        if (head && book && book !== DRAG.book) {
            head.classList.add('lk-drop-into');
            DRAG.target = { type: 'move-entry', book };
        }
    } else {
        const folderEl = el.closest('.lk-folder');
        if (!folderEl) return;
        const folder = folderEl.dataset.folder ?? UNFILED;
        if (folder === folderOf(DRAG.book)) return;
        folderEl.querySelector('.lk-folder-head')?.classList.add('lk-drop-into');
        DRAG.target = { type: 'folder', folder };
    }
}

async function onPointerUp(ev) {
    if (!DRAG || ev.pointerId !== DRAG.id) return;
    const drag = DRAG;
    endDrag();
    if (!drag.active) return;
    // the click that follows a drag must not open or select anything
    const swallow = e => { e.stopPropagation(); e.preventDefault(); };
    document.addEventListener('click', swallow, { capture: true, once: true });
    setTimeout(() => document.removeEventListener('click', swallow, { capture: true }), 50);
    const t = drag.target;
    if (!t) return;
    try {
        if (t.type === 'reorder') reorderEntry(drag.uid, t.uid, t.after);
        else if (t.type === 'move-entry') await moveEntryTo(drag.uid, t.book);
        else if (t.type === 'folder') await moveBook(drag.book, t.folder);
    } catch (err) {
        console.error(LOG, 'Drop failed', err);
        toastr.error(esc(err?.message ?? err), 'Lorekeeper');
    }
}

function endDrag() {
    document.removeEventListener('pointermove', onPointerMove);
    document.removeEventListener('pointerup', onPointerUp);
    document.removeEventListener('pointercancel', endDrag);
    if (!DRAG) return;
    cancelAnimationFrame(DRAG.raf);
    DRAG.ghost?.remove();
    DRAG.row?.classList.remove('is-dragged');
    S.root?.classList.remove('lk-dragging');
    clearDropMarks();
    DRAG = null;
}

// ───────────────────────────── little menu ─────────────────────────────

const MENU = { items: [], folder: null };

function showMenu(anchor, items) {
    closeMenu();
    MENU.items = items;
    const r = anchor.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = 'lk-menu';
    menu.setAttribute('role', 'menu');
    menu.innerHTML = items.map((it, i) => `<button type="button" role="menuitem" class="lk-menu-item${it.danger ? ' lk-danger' : ''}" data-act="menu-item" data-i="${i}"><i class="fa-solid ${it.icon ?? 'fa-circle'}"></i><span>${esc(it.label)}</span></button>`).join('');
    S.root.append(menu);
    const w = menu.offsetWidth, h = menu.offsetHeight;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w));
    let top = r.bottom + 6;
    if (top + h > window.innerHeight - 8) top = Math.max(8, r.top - h - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.querySelector('button')?.focus();
}

function closeMenu() {
    S.root?.querySelectorAll('.lk-menu').forEach(m => m.remove());
}

// ───────────────────────────── setup ─────────────────────────────

export function initWorkspace(deps) {
    D = deps;
    try {
        const { eventSource, eventTypes } = ctx();
        // 2.4.2: these events only matter for "Linked now". SETTINGS_UPDATED fires on every settings save,
        // and the full redraw threw you out of the entry filter while typing.
        const refresh = () => {
            if (!S.root) return;
            let sig = '';
            try { sig = JSON.stringify(D?.currentLinks?.() ?? null); } catch { /* redraw anyway */ }
            if (sig && sig === S.linkSig) return;
            renderTree();
        };
        for (const t of ['CHAT_CHANGED', 'SETTINGS_UPDATED', 'WORLDINFO_SETTINGS_UPDATED', 'CHARACTER_EDITED', 'GROUP_UPDATED']) {
            if (eventTypes?.[t]) eventSource.on(eventTypes[t], refresh);
        }
    } catch (err) { console.warn(LOG, 'Could not listen for chat changes', err); }
    D.cacheStore.getItem('workspaceBookInfo').then(saved => {
        if (saved && typeof saved === 'object') {
            for (const [name, info] of Object.entries(saved)) if (!S.info.has(name)) S.info.set(name, info);
        }
    }).catch(() => {});
    // 2.8.0: file any unfiled book that matches an auto-file rule, once the book list is loaded
    setTimeout(() => autoFileSweep().catch(err => console.warn(LOG, 'Auto-file sweep failed', err)), 6000);
}

/** For debugging from the browser console: window.Lorekeeper._workspace */
export const _workspaceState = S;

window.addEventListener('resize', () => fitTitle());
