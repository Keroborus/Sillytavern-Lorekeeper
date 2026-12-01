/**
 * Lore Sets — named groups of lorebooks you can link to cards in one click.
 *
 * A set has an optional MAIN book (the card's primary lorebook — usually a
 * "1 · Rules" book) and any number of EXTRA books (the card's additional
 * lorebooks — usually "2 · Library" books). Applying a set to a card sets the
 * main book (if the set has one) and adds the extras; removing it takes the
 * extras back off and clears the main book if it is the set's.
 *
 * Sets are stored in extension settings, so they live in settings.json.
 */

import { selected_world_info, world_info, charSetAuxWorlds, setWorldInfoButtonClass } from '../../../world-info.js';
import { getOneCharacter } from '../../../../script.js';

const LOG = '[Lorekeeper/Sets]';
const ctx = () => SillyTavern.getContext();

/** @type {() => any} */
let getSettings = () => ({});
let persist = () => {};

// ───────────────────────────── helpers ─────────────────────────────

function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' }[c]));
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const fileOf = ch => String(ch?.avatar ?? '').replace(/\.[^/.]+$/, '');
const uniq = arr => [...new Set(arr.filter(Boolean))];

function sets() {
    const s = getSettings();
    if (!Array.isArray(s.sets)) s.sets = [];
    return s.sets;
}

function saveSets() {
    persist();
}

function bookNames() {
    return ctx().getWorldInfoNames().slice().sort((a, b) => a.localeCompare(b));
}

function cardLinks(ch) {
    const extras = (world_info?.charLore ?? []).find(l => l.name === fileOf(ch))?.extraBooks ?? [];
    return { main: ch?.data?.extensions?.world || '', extras: [...extras] };
}

/** Does this card currently have everything in the set linked? */
export function cardHasSet(ch, set) {
    const { main, extras } = cardLinks(ch);
    // The set's main book counts whether it's the card's main or was added as an extra (card kept its own main).
    if (set.main && main !== set.main && !extras.includes(set.main)) return false;
    return (set.extras ?? []).every(b => extras.includes(b) || main === b);
}

function currentCharacter() {
    const c = ctx();
    if (c.groupId) return null;
    const ch = c.characters?.[c.characterId];
    return ch ?? null;
}

function setSummary(set) {
    const parts = [];
    if (set.main) parts.push(`<span class="lorebin-badge link-global" title="Main book">${esc(set.main)}</span>`);
    for (const b of set.extras ?? []) parts.push(`<span class="lorebin-badge" title="Extra book">${esc(b)}</span>`);
    return parts.join(' ') || '<span class="lorebin-badge warn">empty set</span>';
}

function missingBooks(set) {
    const names = new Set(ctx().getWorldInfoNames());
    return uniq([set.main, ...(set.extras ?? [])]).filter(b => !names.has(b));
}

// ───────────────────────────── linking ─────────────────────────────

async function setMainBook(ch, name) {
    const c = ctx();
    const res = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers: c.getRequestHeaders(),
        body: JSON.stringify({ avatar: ch.avatar, data: { extensions: { world: name } } }),
    });
    if (!res.ok) throw new Error(`Could not update ${ch.name} (HTTP ${res.status})`);
    try {
        await getOneCharacter(ch.avatar);
    } catch {
        ch.data ??= {};
        ch.data.extensions ??= {};
        ch.data.extensions.world = name;
    }
    const chid = c.characters.findIndex(x => x.avatar === ch.avatar);
    if (String(chid) === String(c.characterId)) {
        // Keep the open character form in sync, or its next save would undo this.
        $('#character_world').val(name);
        setWorldInfoButtonClass(undefined, !!name);
    }
}

/**
 * @returns {Promise<{changedMain: boolean, skippedMain: boolean}>}
 */
export async function applySetToCard(set, ch, { replaceMain = false } = {}) {
    const { main, extras } = cardLinks(ch);
    let newMain = main;
    let changedMain = false;
    let skippedMain = false;

    if (set.main && main !== set.main) {
        if (!main || replaceMain) {
            await setMainBook(ch, set.main);
            newMain = set.main;
            changedMain = true;
        } else {
            skippedMain = true;
        }
    }

    // If the main book is kept and the set's main differs, the set's main still
    // gets linked — as an extra — so the card has every book in the set.
    const wanted = skippedMain ? [set.main, ...(set.extras ?? [])] : (set.extras ?? []);
    const next = uniq([...extras, ...wanted]).filter(b => b !== newMain);
    if (JSON.stringify(next) !== JSON.stringify(extras)) charSetAuxWorlds(fileOf(ch), next);
    return { changedMain, skippedMain };
}

export async function removeSetFromCard(set, ch) {
    const { main, extras } = cardLinks(ch);
    const drop = new Set([set.main, ...(set.extras ?? [])].filter(Boolean));
    // Keep books another applied set still needs? Sets can overlap (e.g. Shared
    // World in two MCU sets); only books that no OTHER set on this card uses go.
    for (const other of sets()) {
        if (other.id === set.id || !cardHasSet(ch, other)) continue;
        for (const b of [other.main, ...(other.extras ?? [])]) drop.delete(b);
    }
    const next = extras.filter(b => !drop.has(b));
    if (next.length !== extras.length) charSetAuxWorlds(fileOf(ch), next);
    if (set.main && main === set.main && drop.has(main)) await setMainBook(ch, '');
}

async function setGlobal(set, on) {
    const books = uniq([set.main, ...(set.extras ?? [])]);
    const quote = s => `"${String(s).replace(/"/g, '\\"')}"`;
    for (const b of books) {
        const isOn = selected_world_info.includes(b);
        if (on === isOn) continue;
        await ctx().executeSlashCommandsWithOptions(`/world state=${on ? 'on' : 'off'} silent=true ${quote(b)}`);
    }
}

// ───────────────────────────── rename / delete tracking ─────────────────────────────

/** Called by LoreBin when it sees a lorebook renamed, so sets keep pointing at it. */
export function onBookRenamed(oldName, newName) {
    let changed = false;
    for (const s of sets()) {
        if (s.main === oldName) { s.main = newName; changed = true; }
        if (s.extras?.includes(oldName)) { s.extras = uniq(s.extras.map(b => b === oldName ? newName : b)); changed = true; }
    }
    if (changed) {
        saveSets();
        console.log(LOG, `Updated sets for rename "${oldName}" → "${newName}"`);
    }
}

// ───────────────────────────── default sets ─────────────────────────────

export function seedDefaults() {
    const s = getSettings();
    if (s.setsSeeded) return;
    const names = new Set(ctx().getWorldInfoNames());
    if (!names.size) return; // lorebook list not loaded yet — try again later
    s.setsSeeded = true;
    const has = b => names.has(b);
    const id = () => `set-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const ygg = ['Yggdrasil · Asgard · Overview', 'Yggdrasil · Asgard · Nobility & Houses', 'Yggdrasil · Asgard · Royal Family', 'Yggdrasil · Jotunheim'].filter(has);
    const candidates = [
        { name: 'MCU · Survive', main: 'MCU · Survive', extras: ['MCU · Shared World'], note: 'MCU through Endgame, no one dies (2024).' },
        { name: 'MCU · Canon', main: 'MCU · Canon', extras: ['MCU · Shared World'], note: 'Official MCU timeline.' },
        { name: 'Real Life', main: 'RL · World', extras: [], note: 'No powers. Companies, families, places.' },
        { name: 'Real Life · Loki Personal', main: 'RL · World', extras: ['RL · Loki Personal'], note: 'Real Life plus Loki\'s family, exes, home and staff.' },
        { name: 'Nine Realms', main: '', extras: ygg, note: 'The Yggdrasil library — add on top of a universe set.' },
    ];
    for (const c of candidates) {
        const books = [c.main, ...c.extras].filter(Boolean);
        if (!books.length || !books.every(has)) continue;
        sets().push({ id: id(), ...c });
    }
    saveSets();
}

// ───────────────────────────── book folders (WorldInfoDrawer) ─────────────────────────────

async function booksByFolder() {
    const names = bookNames();
    const folderOf = new Map();
    const queue = [...names];
    const worker = async () => {
        while (queue.length) {
            const n = queue.shift();
            try {
                const d = await ctx().loadWorldInfo(n);
                folderOf.set(n, String(d?.metadata?.folder ?? '').trim());
            } catch {
                folderOf.set(n, '');
            }
        }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    const groups = new Map();
    for (const n of names) {
        const f = folderOf.get(n) || 'No folder';
        if (!groups.has(f)) groups.set(f, []);
        groups.get(f).push(n);
    }
    return [...groups.entries()].sort((a, b) => {
        if (a[0] === 'No folder') return 1;
        if (b[0] === 'No folder') return -1;
        return a[0].localeCompare(b[0]);
    });
}

// ───────────────────────────── set editor ─────────────────────────────

async function editSet(existing = null) {
    const set = existing ? structuredClone(existing) : { id: `set-${Date.now().toString(36)}`, name: '', main: '', extras: [], note: '' };
    const groups = await booksByFolder();
    const names = bookNames();
    const picked = new Set(set.extras ?? []);

    const root = document.createElement('div');
    root.className = 'lorebin lorebin-set-editor';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-layer-group"></i> ${existing ? 'Edit' : 'New'} Lore Set</h3>
        <div class="lorebin-toolbar">
            <label class="lorebin-field lorebin-grow"><span>Name</span><input class="text_pole lorebin-set-name" placeholder="e.g. MCU · Survive + Nine Realms"></label>
            <label class="lorebin-field lorebin-grow"><span>Main book (optional) — the card's primary lorebook</span>
                <select class="text_pole lorebin-set-main"><option value="">— none (keep the card's own) —</option>${names.map(n => `<option value="${esc(n)}">${esc(n)}</option>`).join('')}</select>
            </label>
        </div>
        <label class="lorebin-field"><span>Note (optional)</span><input class="text_pole lorebin-set-note" placeholder="What this set is for"></label>
        <div class="lorebin-toolbar">
            <label class="lorebin-field lorebin-grow"><span>Extra books — tick everything this set should add</span><input type="search" class="text_pole lorebin-search" placeholder="Filter books…"></label>
        </div>
        <div class="lorebin-list lorebin-set-books">${groups.map(([folder, books]) => `
            <div class="lorebin-folder" data-folder="${esc(folder)}">
                <div class="lorebin-folder-head"><i class="fa-solid fa-folder"></i> ${esc(folder)} <small>(${books.length})</small></div>
                ${books.map(b => `<label class="lorebin-row lorebin-subrow" data-name="${esc(b)}">
                    <input type="checkbox" ${picked.has(b) ? 'checked' : ''}>
                    <span class="lorebin-main"><span class="lorebin-name">${esc(b)}</span></span>
                </label>`).join('')}
            </div>`).join('')}
        </div>
        <div class="lorebin-hint">Tip: keep sets small and stackable — a universe set (Rules + Shared) and a library set (e.g. Nine Realms) can both be applied to the same card.</div>`;

    const $ = sel => root.querySelector(sel);
    $('.lorebin-set-name').value = set.name;
    $('.lorebin-set-main').value = set.main && names.includes(set.main) ? set.main : '';
    $('.lorebin-set-note').value = set.note ?? '';

    const syncRows = () => {
        const main = $('.lorebin-set-main').value;
        root.querySelectorAll('.lorebin-set-books .lorebin-row').forEach(row => {
            const n = row.dataset.name;
            const isMain = n === main;
            row.classList.toggle('selected', picked.has(n) && !isMain);
            row.classList.toggle('lorebin-is-main', isMain);
            const cb = row.querySelector('input');
            cb.checked = picked.has(n) && !isMain;
            cb.disabled = isMain;
        });
    };
    $('.lorebin-set-main').addEventListener('change', syncRows);
    $('.lorebin-search').addEventListener('input', e => {
        const q = e.target.value.trim().toLowerCase();
        root.querySelectorAll('.lorebin-set-books .lorebin-folder').forEach(f => {
            let any = false;
            f.querySelectorAll('.lorebin-row').forEach(r => {
                const hit = !q || r.dataset.name.toLowerCase().includes(q) || f.dataset.folder.toLowerCase().includes(q);
                r.classList.toggle('lorebin-hidden', !hit);
                any ||= hit;
            });
            f.classList.toggle('lorebin-hidden', !any);
        });
    });
    $('.lorebin-set-books').addEventListener('click', ev => {
        const row = ev.target.closest('.lorebin-row');
        if (!row || row.classList.contains('lorebin-is-main')) return;
        ev.preventDefault();
        const n = row.dataset.name;
        picked.has(n) ? picked.delete(n) : picked.add(n);
        syncRows();
    });
    syncRows();

    const result = await ctx().callGenericPopup(root, ctx().POPUP_TYPE.CONFIRM, '', {
        wide: true, large: true, okButton: existing ? 'Save set' : 'Create set', cancelButton: 'Cancel', allowVerticalScrolling: true,
    });
    if (!result) return null;

    const name = $('.lorebin-set-name').value.trim();
    const main = $('.lorebin-set-main').value;
    const extras = [...picked].filter(b => b !== main);
    if (!name) {
        toastr.warning('A set needs a name.', 'Lore Sets');
        return null;
    }
    if (!main && !extras.length) {
        toastr.warning('A set needs at least one book.', 'Lore Sets');
        return null;
    }
    if (sets().some(s => s.id !== set.id && s.name.toLowerCase() === name.toLowerCase())) {
        toastr.warning(`There is already a set called “${esc(name)}”.`, 'Lore Sets', { escapeHtml: false });
        return null;
    }
    Object.assign(set, { name, main, extras, note: $('.lorebin-set-note').value.trim() });
    const list = sets();
    const i = list.findIndex(s => s.id === set.id);
    if (i === -1) list.push(set); else list[i] = set;
    saveSets();
    return set;
}

// ───────────────────────────── card picker (apply to many) ─────────────────────────────

async function pickCards(set) {
    const c = ctx();
    const chars = (c.characters ?? []).map((ch, i) => ({ ch, i, has: cardHasSet(ch, set), links: cardLinks(ch) }))
        .sort((a, b) => (b.has - a.has) || String(a.ch.name).localeCompare(String(b.ch.name)));
    const ticked = new Set(chars.filter(x => x.has).map(x => x.ch.avatar));
    const initially = new Set(ticked);

    const root = document.createElement('div');
    root.className = 'lorebin lorebin-card-picker';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-users"></i> Cards using “${esc(set.name)}”</h3>
        <div class="lorebin-hint">${setSummary(set)}</div>
        <div class="lorebin-toolbar">
            <label class="lorebin-field lorebin-grow"><span>Search cards</span><input type="search" class="text_pole lorebin-search" placeholder="Name or file…"></label>
            <label class="lorebin-field"><span>Show</span><select class="text_pole lorebin-filter">
                <option value="all">All cards</option><option value="has">Using this set</option><option value="not">Not using it</option><option value="nobook">Cards with no lorebook</option>
            </select></label>
        </div>
        ${set.main ? `<label class="checkbox_label"><input type="checkbox" class="lorebin-replace-main"> <span>Replace a card's existing main book with <b>${esc(set.main)}</b> (otherwise it's added as an extra book)</span></label>` : ''}
        <div class="lorebin-selectbar"><div class="menu_button lorebin-sel-all">Tick shown</div><div class="menu_button lorebin-sel-none">Untick shown</div><span class="lorebin-count"></span></div>
        <div class="lorebin-list"></div>
        <div class="lorebin-hint">Tick = the card gets this set. Untick a card that has it = the set's books are removed from that card.</div>`;
    const $ = sel => root.querySelector(sel);
    const state = { q: '', filter: 'all', last: null };

    const visible = () => chars.filter(x => {
        if (state.filter === 'has' && !x.has) return false;
        if (state.filter === 'not' && x.has) return false;
        if (state.filter === 'nobook' && (x.links.main || x.links.extras.length)) return false;
        const q = state.q.trim().toLowerCase();
        return !q || String(x.ch.name).toLowerCase().includes(q) || fileOf(x.ch).toLowerCase().includes(q);
    });
    const count = () => {
        const add = [...ticked].filter(a => !initially.has(a)).length;
        const rem = [...initially].filter(a => !ticked.has(a)).length;
        $('.lorebin-count').textContent = `${ticked.size} ticked · ${add} to add · ${rem} to remove`;
    };
    const render = () => {
        const shown = visible();
        $('.lorebin-list').innerHTML = shown.length ? shown.map((x, i) => {
            const linked = [x.links.main && `<span class="lorebin-badge link-global">${esc(x.links.main)}</span>`, ...x.links.extras.map(b => `<span class="lorebin-badge">${esc(b)}</span>`)].filter(Boolean).join(' ');
            return `<label class="lorebin-row${ticked.has(x.ch.avatar) ? ' selected' : ''}" data-avatar="${esc(x.ch.avatar)}" data-index="${i}">
                <input type="checkbox" ${ticked.has(x.ch.avatar) ? 'checked' : ''}>
                <span class="lorebin-main"><span class="lorebin-name">${esc(x.ch.name)} <small class="lorebin-uid">${esc(fileOf(x.ch))}</small>${x.has ? '<span class="lorebin-badge link-char">has set</span>' : ''}</span>
                <span class="lorebin-sub lorebin-links">${linked || '<span class="lorebin-badge unlinked">no lorebooks</span>'}</span></span>
            </label>`;
        }).join('') : '<div class="lorebin-empty">No cards match.</div>';
        count();
    };
    const sync = () => {
        root.querySelectorAll('.lorebin-list .lorebin-row').forEach(r => {
            const on = ticked.has(r.dataset.avatar);
            r.classList.toggle('selected', on);
            r.querySelector('input').checked = on;
        });
        count();
    };
    $('.lorebin-search').addEventListener('input', e => { state.q = e.target.value; state.last = null; render(); });
    $('.lorebin-filter').addEventListener('change', e => { state.filter = e.target.value; state.last = null; render(); });
    $('.lorebin-sel-all').addEventListener('click', () => { visible().forEach(x => ticked.add(x.ch.avatar)); sync(); });
    $('.lorebin-sel-none').addEventListener('click', () => { visible().forEach(x => ticked.delete(x.ch.avatar)); sync(); });
    $('.lorebin-list').addEventListener('click', ev => {
        const row = ev.target.closest('.lorebin-row');
        if (!row) return;
        ev.preventDefault();
        const a = row.dataset.avatar;
        const idx = Number(row.dataset.index);
        const on = !ticked.has(a);
        if (ev.shiftKey && state.last !== null) {
            const shown = visible();
            for (let i = Math.min(idx, state.last); i <= Math.max(idx, state.last); i++) on ? ticked.add(shown[i].ch.avatar) : ticked.delete(shown[i].ch.avatar);
        } else {
            on ? ticked.add(a) : ticked.delete(a);
        }
        state.last = idx;
        sync();
    });
    render();

    const ok = await c.callGenericPopup(root, c.POPUP_TYPE.CONFIRM, '', { wide: true, large: true, okButton: 'Apply changes', cancelButton: 'Cancel', allowVerticalScrolling: true });
    if (!ok) return;
    const replaceMain = !!root.querySelector('.lorebin-replace-main')?.checked;
    const toAdd = chars.filter(x => ticked.has(x.ch.avatar) && !initially.has(x.ch.avatar)).map(x => x.ch);
    const toRemove = chars.filter(x => !ticked.has(x.ch.avatar) && initially.has(x.ch.avatar)).map(x => x.ch);
    await runOnCards(set, toAdd, toRemove, { replaceMain });
}

async function runOnCards(set, toAdd, toRemove, { replaceMain = false } = {}) {
    let added = 0;
    let removed = 0;
    let keptMain = 0;
    const failed = [];
    for (const ch of toAdd) {
        try {
            const r = await applySetToCard(set, ch, { replaceMain });
            added++;
            if (r.skippedMain) keptMain++;
        } catch (err) {
            console.error(LOG, err);
            failed.push(ch.name);
        }
    }
    for (const ch of toRemove) {
        try {
            await removeSetFromCard(set, ch);
            removed++;
        } catch (err) {
            console.error(LOG, err);
            failed.push(ch.name);
        }
    }
    const bits = [];
    if (added) bits.push(`added to ${plural(added, 'card', 'cards')}`);
    if (removed) bits.push(`removed from ${plural(removed, 'card', 'cards')}`);
    let msg = `“${esc(set.name)}” ${bits.join(' and ') || 'unchanged'}.`;
    if (keptMain) msg += `<br>${plural(keptMain, 'card kept its', 'cards kept their')} own main book; ${esc(set.main)} was added as an extra book.`;
    if (failed.length) toastr.error(`Failed: ${failed.map(esc).join(', ')}`, 'Lore Sets', { escapeHtml: false });
    toastr.success(msg, 'Lore Sets', { escapeHtml: false });
    refreshSetsView();
}

// ───────────────────────────── main view ─────────────────────────────

let setsView = null;

export async function openLoreSets() {
    seedDefaults();
    const root = document.createElement('div');
    root.className = 'lorebin lorebin-sets';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-layer-group"></i> Lore Sets</h3>
        <div class="lorebin-current"></div>
        <div class="lorebin-selectbar">
            <div class="menu_button menu_button_icon lorebin-new-set"><i class="fa-solid fa-plus"></i> New set</div>
            <span class="lorebin-count"></span>
        </div>
        <div class="lorebin-list lorebin-set-list"></div>
        <div class="lorebin-hint">A set links its main book (optional) and extra books to a card in one click. Sets stack: apply a universe set and a library set to the same card. Removing a set keeps any book another applied set still needs.</div>`;
    const $ = sel => root.querySelector(sel);

    const render = () => {
        const ch = currentCharacter();
        const c = ctx();
        $('.lorebin-current').innerHTML = ch
            ? (() => {
                const l = cardLinks(ch);
                const linked = [l.main && `<span class="lorebin-badge link-global" title="Main book">${esc(l.main)}</span>`, ...l.extras.map(b => `<span class="lorebin-badge">${esc(b)}</span>`)].filter(Boolean).join(' ');
                return `<div class="lorebin-current-card"><i class="fa-solid fa-user"></i> <b>${esc(ch.name)}</b> <span class="lorebin-links">${linked || '<span class="lorebin-badge unlinked">no lorebooks</span>'}</span></div>`;
            })()
            : `<div class="lorebin-hint">${c.groupId ? 'A group chat is open — use “Cards…” to pick cards.' : 'No character open — use “Cards…” to pick cards.'}</div>`;

        const list = sets();
        $('.lorebin-count').textContent = plural(list.length, 'set', 'sets');
        const chars = c.characters ?? [];
        $('.lorebin-set-list').innerHTML = list.length ? list.map(s => {
            const users = chars.filter(x => cardHasSet(x, s)).length;
            const missing = missingBooks(s);
            const onCurrent = ch && cardHasSet(ch, s);
            const allGlobal = uniq([s.main, ...(s.extras ?? [])]).every(b => selected_world_info.includes(b));
            return `<div class="lorebin-batch lorebin-set${onCurrent ? ' checked' : ''}" data-id="${esc(s.id)}">
                <div class="lorebin-batch-head">
                    <div class="lorebin-main">
                        <span class="lorebin-name"><i class="fa-solid fa-layer-group"></i> ${esc(s.name)} ${onCurrent ? '<span class="lorebin-badge link-char">on this card</span>' : ''}</span>
                        <span class="lorebin-sub lorebin-links">${setSummary(s)}</span>
                        <span class="lorebin-sub">${s.note ? esc(s.note) + ' · ' : ''}${plural(users, 'card uses', 'cards use')} it${missing.length ? ` · <span class="lorebin-warn-text"><i class="fa-solid fa-triangle-exclamation"></i> missing: ${missing.map(esc).join(', ')}</span>` : ''}</span>
                    </div>
                    ${ch ? (onCurrent
                        ? `<div class="menu_button lorebin-set-remove" title="Remove this set's books from ${esc(ch.name)}"><i class="fa-solid fa-minus"></i> This card</div>`
                        : `<div class="menu_button lorebin-set-apply" title="Link this set to ${esc(ch.name)}"><i class="fa-solid fa-plus"></i> This card</div>`) : ''}
                    <div class="menu_button lorebin-set-cards" title="Pick which cards use this set"><i class="fa-solid fa-users"></i> Cards…</div>
                    <div class="menu_button lorebin-set-global" title="${allGlobal ? 'Turn these books off globally' : 'Turn these books on for every chat'}"><i class="fa-solid fa-globe"></i> ${allGlobal ? 'Global off' : 'Global on'}</div>
                    <div class="menu_button lorebin-set-edit" title="Edit"><i class="fa-solid fa-pen"></i></div>
                    <div class="menu_button lorebin-set-delete" title="Delete set (books are not touched)"><i class="fa-solid fa-trash-can"></i></div>
                </div>
            </div>`;
        }).join('') : '<div class="lorebin-empty">No sets yet — click “New set”.</div>';
    };

    $('.lorebin-new-set').addEventListener('click', async () => { if (await editSet()) render(); });
    $('.lorebin-set-list').addEventListener('click', async ev => {
        const el = ev.target.closest('.lorebin-set');
        if (!el) return;
        const set = sets().find(s => s.id === el.dataset.id);
        if (!set) return;
        const ch = currentCharacter();
        try {
            if (ev.target.closest('.lorebin-set-apply') && ch) {
                let replaceMain = false;
                const { main } = cardLinks(ch);
                if (set.main && main && main !== set.main) {
                    replaceMain = !!(await ctx().Popup.show.confirm(
                        `Replace ${esc(ch.name)}'s main book?`,
                        `<p>The card's main book is <b>${esc(main)}</b>. Replace it with <b>${esc(set.main)}</b>?</p><p>Choose <i>No</i> to keep it — ${esc(set.main)} will be added as an extra book instead.</p>`,
                        { okButton: 'Replace', cancelButton: 'No, keep it' },
                    ));
                }
                await runOnCards(set, [ch], [], { replaceMain });
            } else if (ev.target.closest('.lorebin-set-remove') && ch) {
                await runOnCards(set, [], [ch]);
            } else if (ev.target.closest('.lorebin-set-cards')) {
                await pickCards(set);
            } else if (ev.target.closest('.lorebin-set-global')) {
                const allGlobal = uniq([set.main, ...(set.extras ?? [])]).every(b => selected_world_info.includes(b));
                await setGlobal(set, !allGlobal);
                toastr.info(`“${esc(set.name)}” turned ${allGlobal ? 'off' : 'on'} globally.`, 'Lore Sets', { escapeHtml: false });
            } else if (ev.target.closest('.lorebin-set-edit')) {
                await editSet(set);
            } else if (ev.target.closest('.lorebin-set-delete')) {
                const ok = await ctx().Popup.show.confirm(`Delete the set “${esc(set.name)}”?`, 'Only the set is deleted. Lorebooks and the links already on cards stay as they are.');
                if (!ok) return;
                const list = sets();
                list.splice(list.indexOf(set), 1);
                saveSets();
            } else {
                return;
            }
        } catch (err) {
            console.error(LOG, err);
            toastr.error(esc(err.message), 'Lore Sets', { escapeHtml: false });
        }
        render();
    });

    setsView = { render };
    render();
    await ctx().callGenericPopup(root, ctx().POPUP_TYPE.TEXT, '', { wide: true, large: true, okButton: 'Close', allowVerticalScrolling: true });
    setsView = null;
}

function refreshSetsView() {
    setsView?.render();
}

// ───────────────────────────── slash commands ─────────────────────────────

function findSet(name) {
    const n = String(name ?? '').trim().toLowerCase();
    return sets().find(s => s.name.toLowerCase() === n) ?? sets().find(s => s.name.toLowerCase().startsWith(n));
}

function registerSlash() {
    const { SlashCommandParser, SlashCommand } = ctx();
    if (!SlashCommandParser || !SlashCommand) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loresets',
        callback: async () => { openLoreSets(); return ''; },
        helpString: 'Open Lorekeeper Lore Sets.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loreset-apply',
        callback: async (args, value) => {
            const set = findSet(value);
            const ch = currentCharacter();
            if (!set) { toastr.warning(`No set called “${esc(value)}”.`, 'Lore Sets', { escapeHtml: false }); return ''; }
            if (!ch) { toastr.warning('Open a character first.', 'Lore Sets'); return ''; }
            await runOnCards(set, [ch], [], { replaceMain: String(args?.replace ?? '') === 'true' });
            return '';
        },
        helpString: 'Link a Lore Set to the open character. <code>/loreset-apply MCU · Survive</code>. Add <code>replace=true</code> to replace an existing main book.',
    }));
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'loreset-remove',
        callback: async (_args, value) => {
            const set = findSet(value);
            const ch = currentCharacter();
            if (!set || !ch) { toastr.warning(!set ? `No set called “${esc(value)}”.` : 'Open a character first.', 'Lore Sets', { escapeHtml: false }); return ''; }
            await runOnCards(set, [], [ch]);
            return '';
        },
        helpString: 'Remove a Lore Set\'s books from the open character.',
    }));
}

// ───────────────────────────── init ─────────────────────────────

export function initLoreSets({ settings, save }) {
    getSettings = settings;
    persist = save;
    registerSlash();
    try { seedDefaults(); } catch (err) { console.warn(LOG, 'Could not create default sets', err); }
}

export function getLoreSetsApi() {
    return { openLoreSets, sets: () => structuredClone(sets()), onBookRenamed };
}
