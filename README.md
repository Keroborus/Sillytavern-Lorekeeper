# Lorekeeper — lorebooks, Lore Sets and a recycle bin for SillyTavern

Lorekeeper is the new name for LoreBin. It adds a full-screen lorebook workspace and keeps LoreBin's tools as features.

## The workspace

- **Left:** your folders and books. Click a book to open its entries underneath it: filter, show All / On / Off / Always on, sort, and add a new entry. Dots: gold = on, purple = always on, hollow = switched off.
- **Right:** the open book's information (folder, notes, entry and token counts, what uses it) with Rename, Move to folder, Export and more. Below it, the selected entry's editor, with previous / next buttons. The settings you rarely need sit under **Advanced**: secondary-key logic, inclusion groups, sticky / cooldown / delay, recursion, extra scanning, character and tag filters, generation types, automation ID and outlet.
- **Phone:** one column at a time. Tap an entry to edit it, the back arrow to return to the list.
- Only the open book's entries are put on the page, so it stays fast on phones (WorldInfoDrawer builds every entry of every book).
- Folders are stored in each book (`metadata.folder`), the same place WorldInfoDrawer keeps them. Empty folders are remembered in Lorekeeper's settings.
- Changes save on their own a moment after you stop typing.
- **Search** (top left) looks through every book: book names, folders and notes, plus each entry's title, keywords (primary and secondary) and text. Several words must all match. Results show under their books with the matching text highlighted; click one to open it. While searching, the open book only lists its matches, and previous / next steps through them.
- **Drag and drop:** drag a book onto a folder to move it there. Drag an entry up or down to put it in your own order (the sort switches to Custom, SillyTavern's own custom order), or onto another book to move it there. On a phone, drag by the grip (⋮⋮) at the left of a row, so scrolling still works.
- Scrollbars are thin and use the theme's colours, like Yggdrasil's Library page. Yggdrasil's Interface → Scrollbars setting still wins.

## Opening it

- The **World Info** button in the top bar (hold **Alt** to get the classic editor instead; this can be switched off in Lorekeeper's settings)
- Wand (Extensions) menu → **Lorekeeper**
- The book-atlas button in the classic World Info editor's toolbar
- `/lorekeeper [book name]`

## Auto-file rules (2.8.0)

A book whose name starts with a set prefix, and that isn't in a folder yet, goes into that folder by itself: when it's saved (a new book from MemoryBooks or Tracker Enhanced's milestones) and once each time SillyTavern starts. Books you move by hand stay where you put them, since only unfiled books are filed.

Edit the rules from any folder's menu (the ⋯ button) → **Auto-file rules…**, one per line: `name starts with → folder`. The defaults:

- `~ Milestones → 6 · Chat · Memory & Timelines` (Tracker Enhanced's milestone lorebooks)
- `Ω -  → 6 · Chat · Memory & Timelines` (MemoryBooks, named "Ω - {{char}} & {{user}} - {{chat}}")

Clear the box to turn auto-filing off.

## Activation settings (2.6.0)

**Tools → Activation settings** shows SillyTavern's global World Info activation settings without opening the classic drawer: scan depth, context %, budget cap, min activations, max depth, max recursion steps, insertion strategy, and the include names, recursive scan, case-sensitive, match whole words, group scoring and overflow alert switches.

- Each control drives SillyTavern's own control, so changes save immediately and SillyTavern's rules still apply (min activations and max recursion steps switch each other off; the one being ignored is dimmed).
- A line at the top works out how many lore tokens each message may use, from context % of your context size and the cap.
- If SillyTavern's own drawer changes a value while the popup is open, the popup follows it.

## Lore used (2.4.0)

- Lorekeeper remembers which lorebook entries went into the prompt for each reply and saves the list with the reply in the chat (`message.extra.lore_used`: `[{ world, uid, title, constant }]`). Each swipe keeps its own list.
- Background generations (trackers, summaries, other extensions' quiet prompts) are left out. Replies made before 2.4.0 have no list.
- Yggdrasil shows the list as chips under each reply (Messages → Portrait card → Lore used); a chip opens its entry here.
- Switch it off in Lorekeeper's settings: "Remember which lorebook entries each reply used".
- 2.5.0: each entry also records what brought it in (`why`): `{ key }` for the keyword found in the recent messages (a regex key records the text it matched; `also` for a secondary key), `{ key, by }` when the key was found in another entry's text that went in. Always-on entries have none. Worked out the way World Info matches (scan depth, case, whole words), since SillyTavern doesn't say.
- For other extensions: `window.Lorekeeper.loreUsed(messageId)`, `window.Lorekeeper.openEntry(book, uid)`, and a `lorekeeper:lore-used` event on `document` (`detail.id`) when a list is saved.

## Linked now (2.3.0)

Above the folders, **Linked now** lists the books in use right now, grouped by **Character** (the open character's main book and extra books, or every member's books in a group chat), **Chat**, **Persona** and, when any are selected, **Global**. Click one to open it in its folder. The section folds away with its arrow and remembers that.

In the folder lists, a small **check-circle** after a book's name marks a book that is linked right now; hover it to see what it is linked to. Both update when you change chat, character or persona.

Long entry titles now wrap onto more lines instead of running off the screen.

## Book page (2.2.0)

Open a book and leave the entry unselected (or press the list button at the top of the entry editor, or the ⓘ next to the book) to see the **book page**: the book's information above a list of every entry. Each row has:

- an **on/off switch**,
- the **title**: click it to open the entry in the full editor,
- the entry's **keys** (and how many secondary keys it needs),
- its **token count**,
- a **pin** to make it always on (or keyword-triggered again),
- a **pencil** to edit the title, keys and secondary keys right in the list (Enter or Done to finish).

The list uses the same filter, view (All / On / Off / Always on) and sort as the sidebar. **All on** and **All off** switch every entry currently shown, after a confirmation.

## Features carried over from LoreBin

- **Lore Sets:** named groups of lorebooks you can link to cards in one click.
- **Bulk delete:** entries or whole books, with search and filters.
- **Recycle bin:** every deletion from any editor is kept for 30 days by default, with an undo pop-up.
- **Repair links:** points card and set links at renamed or retired books.
- **Activation settings:** SillyTavern's global lorebook activation settings (see above).

Slash commands `/lorebin`, `/lore-bulkdelete`, `/loresets`, `/loreset-apply` and `/loreset-remove` still work.

## Moving from LoreBin

The first time Lorekeeper runs it copies LoreBin's settings and Lore Sets. The recycle bin is in the same browser storage, so it carries over too. If LoreBin (or WorldInfoDrawer) is still switched on, Lorekeeper waits and offers to turn it off and reload.

## Notes

- The recycle bin lives in this browser (IndexedDB). It isn't shared between browsers or devices.
- Renaming a book uses SillyTavern's own rename, so character, persona and global links follow it.
- Fixed in 2.0.0: LoreBin missed most deletions after the first save in a session. They now all reach the bin.
