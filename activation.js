/**
 * Lorekeeper — Activation settings (2.6.0)
 *
 * SillyTavern's global World Info activation settings, in a popup under Tools.
 *
 * Nothing is stored here. Each control drives SillyTavern's own control in the classic
 * World Info drawer (it stays in the page even while the drawer is closed) and fires the
 * same event SillyTavern listens for, so SillyTavern updates its value, saves its settings
 * and applies its own rules (for example, Min Activations and Max Recursion Steps switch
 * each other off). After every change the popup reads all values back from SillyTavern.
 */

const ctx = () => SillyTavern.getContext();

/** id of SillyTavern's control, label, help text, and the event SillyTavern listens for */
const NUMBERS = [
    { id: 'world_info_depth', label: 'Scan depth', unit: 'messages', help: 'How many recent messages are searched for keywords.', min: 0, max: 1000 },
    { id: 'world_info_budget', label: 'Context %', unit: '%', help: 'Share of the context that lore may use.', min: 1, max: 100 },
    { id: 'world_info_budget_cap', label: 'Budget cap', unit: 'tokens', help: 'Hard limit on lore tokens per message. 0 = no cap.', min: 0, max: 65536 },
    { id: 'world_info_min_activations', label: 'Min activations', unit: 'entries', help: 'Keep scanning further back until this many entries fire. Turns off Max recursion steps.', min: 0, max: 100 },
    { id: 'world_info_min_activations_depth_max', label: 'Max depth', unit: 'messages', help: 'How far back Min activations may look. 0 = unlimited (stops at the budget).', min: 0, max: 100 },
    { id: 'world_info_max_recursion_steps', label: 'Max recursion steps', unit: 'steps', help: '0 = unlimited, 1 = scan once with no recursion, 2 = recurse once, and so on. Turns off Min activations.', min: 0, max: 10 },
];
const STRATEGIES = [['0', 'Sorted evenly'], ['1', 'Character lore first'], ['2', 'Global lore first']];
const CHECKS = [
    { id: 'world_info_include_names', ev: 'input', label: 'Include names', help: 'Scan the speaker\'s name with each message.' },
    { id: 'world_info_recursive', ev: 'input', label: 'Recursive scan', help: 'Entries can set off other entries by mentioning their keywords.' },
    { id: 'world_info_case_sensitive', ev: 'input', label: 'Case-sensitive', help: 'Keywords match capital letters exactly (entries can override this).' },
    { id: 'world_info_match_whole_words', ev: 'input', label: 'Match whole words', help: 'A one-word keyword won\'t match inside another word (entries can override this).' },
    { id: 'world_info_use_group_scoring', ev: 'change', label: 'Use group scoring', help: 'In an inclusion group, only the entries with the most keyword matches compete.' },
    { id: 'world_info_overflow_alert', ev: 'change', label: 'Alert on overflow', help: 'Show a warning when lore goes over the budget.' },
];

const el = id => /** @type {HTMLInputElement|HTMLSelectElement|null} */ (document.getElementById(id));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** The context size SillyTavern is using right now, if it says. */
function contextSize() {
    const c = ctx();
    let n = 0;
    try {
        if (typeof c.getMaxContextSize === 'function') n = Number(c.getMaxContextSize());
        else if (c.mainApi === 'openai') n = Number(c.chatCompletionSettings?.openai_max_context);
        else n = Number(c.maxContext);
    } catch { n = 0; }
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Hand a value to SillyTavern's own control and fire its event. */
function push(id, value, ev = 'input') {
    const src = el(id);
    if (!src) return false;
    if (src instanceof HTMLInputElement && src.type === 'checkbox') src.checked = Boolean(value);
    else src.value = String(value);
    // jQuery handlers are bound on these controls, so trigger through jQuery when it's there
    if (window.jQuery) window.jQuery(src).trigger(ev);
    else src.dispatchEvent(new Event(ev, { bubbles: true }));
    return true;
}

function build() {
    const root = document.createElement('div');
    root.className = 'lorebin lk-act';
    root.innerHTML = `
        <h3 class="lorebin-title"><i class="fa-solid fa-sliders"></i> Activation settings</h3>
        <p class="lorebin-hint lk-act-intro">SillyTavern's global settings for when lorebook entries fire and how much lore fits in a message. They apply to every chat. Changes save right away.</p>
        <div class="lk-act-budget" aria-live="polite"></div>
        <div class="lk-act-grid">
            ${NUMBERS.map(n => `
                <label class="lk-act-field" data-lk-for="${n.id}">
                    <span class="lk-act-label">${esc(n.label)}</span>
                    <span class="lk-act-input"><input type="number" inputmode="numeric" min="${n.min}" max="${n.max}" step="1" data-num="${n.id}"><small>${esc(n.unit)}</small></span>
                    <small class="lk-act-help">${esc(n.help)}</small>
                </label>`).join('')}
            <label class="lk-act-field" data-lk-for="world_info_character_strategy">
                <span class="lk-act-label">Insertion strategy</span>
                <span class="lk-act-input"><select data-sel="world_info_character_strategy">${STRATEGIES.map(([v, t]) => `<option value="${v}">${esc(t)}</option>`).join('')}</select></span>
                <small class="lk-act-help">Which lore wins the budget first: the card's books, the global books, or both sorted together by order. Chat and persona books always go first.</small>
            </label>
        </div>
        <div class="lk-act-checks">
            ${CHECKS.map(c => `
                <label class="lk-act-check" data-lk-for="${c.id}">
                    <input type="checkbox" data-chk="${c.id}">
                    <span><b>${esc(c.label)}</b><small>${esc(c.help)}</small></span>
                </label>`).join('')}
        </div>
        <p class="lorebin-hint lk-act-missing" hidden>Some of SillyTavern's controls weren't found on the page, so those settings are greyed out. Open the classic World Info drawer once (Alt-click the World Info button) and try again.</p>`;
    return root;
}

/** Read every value back from SillyTavern's controls. */
function pull(root) {
    let missing = false;
    for (const n of NUMBERS) {
        const src = el(n.id), mine = root.querySelector(`[data-num="${n.id}"]`);
        if (!src) { missing = true; mine.disabled = true; continue; }
        if (document.activeElement !== mine) mine.value = src.value;
    }
    const strat = el('world_info_character_strategy'), mineStrat = root.querySelector('[data-sel="world_info_character_strategy"]');
    if (strat) mineStrat.value = strat.value; else { missing = true; mineStrat.disabled = true; }
    for (const c of CHECKS) {
        const src = el(c.id), mine = root.querySelector(`[data-chk="${c.id}"]`);
        if (!src) { missing = true; mine.disabled = true; continue; }
        mine.checked = /** @type {HTMLInputElement} */ (src).checked;
    }
    root.querySelector('.lk-act-missing').hidden = !missing;
    // Min activations and Max recursion steps can't both be on; dim the one that's ignored
    const minAct = Number(el('world_info_min_activations')?.value ?? 0);
    const steps = Number(el('world_info_max_recursion_steps')?.value ?? 0);
    root.querySelector('[data-lk-for="world_info_min_activations_depth_max"]')?.classList.toggle('lk-act-idle', minAct === 0);
    root.querySelector('[data-lk-for="world_info_max_recursion_steps"]')?.classList.toggle('lk-act-idle', minAct > 0);
    root.querySelector('[data-lk-for="world_info_min_activations"]')?.classList.toggle('lk-act-idle', steps > 0 && minAct === 0);
    showBudget(root);
}

/** "Lore may use up to N tokens per message", from Context %, the context size and the cap. */
function showBudget(root) {
    const pct = Number(el('world_info_budget')?.value ?? 0);
    const cap = Number(el('world_info_budget_cap')?.value ?? 0);
    const size = contextSize();
    const fromPct = size ? Math.round(size * pct / 100) : 0;
    const box = root.querySelector('.lk-act-budget');
    let line;
    if (size && cap > 0) {
        const eff = Math.min(fromPct, cap);
        line = `Lore may use up to about <b>${eff.toLocaleString()}</b> tokens per message: ${pct}% of your ${size.toLocaleString()}-token context is ${fromPct.toLocaleString()}, ${cap < fromPct ? 'and the cap is lower' : 'which is below the cap'}.`;
    } else if (size) {
        line = `Lore may use up to about <b>${fromPct.toLocaleString()}</b> tokens per message (${pct}% of your ${size.toLocaleString()}-token context). No cap is set.`;
    } else {
        line = cap > 0 ? `Lore may use ${pct}% of the context, up to a cap of <b>${cap.toLocaleString()}</b> tokens.` : `Lore may use ${pct}% of the context. No cap is set.`;
    }
    box.innerHTML = `<i class="fa-solid fa-gauge-high"></i><span>${line} Entries marked "Ignore the token budget" always get in.</span>`;
}

export async function openActivationSettings() {
    const root = build();
    pull(root);

    const commitNumber = input => {
        const n = NUMBERS.find(x => x.id === input.dataset.num);
        if (!n || input.value === '') return;
        const v = Math.min(n.max, Math.max(n.min, Math.round(Number(input.value))));
        if (!Number.isFinite(v)) return;
        input.value = String(v);
        push(n.id, v, 'input');
        pull(root);
    };
    root.addEventListener('change', ev => {
        const t = /** @type {HTMLElement} */ (ev.target);
        if (t.dataset.num) commitNumber(t);
        else if (t.dataset.sel) { push(t.dataset.sel, /** @type {HTMLSelectElement} */ (t).value, 'change'); pull(root); }
        else if (t.dataset.chk) {
            const c = CHECKS.find(x => x.id === t.dataset.chk);
            push(c.id, /** @type {HTMLInputElement} */ (t).checked, c.ev);
            pull(root);
        }
    });
    root.addEventListener('keydown', ev => {
        const t = /** @type {HTMLElement} */ (ev.target);
        if (ev.key === 'Enter' && t.dataset.num) { ev.preventDefault(); commitNumber(t); }
    });

    // If SillyTavern's own drawer changes a value while this is open, follow it.
    const ids = [...NUMBERS.map(n => n.id), 'world_info_character_strategy', ...CHECKS.map(c => c.id)];
    const follow = () => pull(root);
    for (const id of ids) el(id)?.addEventListener('input', follow);
    try {
        await ctx().callGenericPopup(root, ctx().POPUP_TYPE.TEXT, '', { wide: false, large: false, okButton: 'Close', allowVerticalScrolling: true });
    } finally {
        for (const id of ids) el(id)?.removeEventListener('input', follow);
    }
}
