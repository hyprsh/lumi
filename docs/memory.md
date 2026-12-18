# Memory

## Context

The prompt is **append-only**, so the model server can reuse its cache:

```
[system prompt: fixed]  [older messages]  [newest user message + context block]
```

- The **system prompt** holds only stable things: persona, rules, user name, tools. No time, no memories.
- The **context block** goes with the newest user message, rendered as `<context>\n{block}\n</context>\n\n{text}`. It holds the current local time, the line `This message is in German: answer in German unless it asks for another language.` (or English) when the message's common words leave little doubt (`languageOf` in `server/src/language.ts`: one language leads by two words, and the user's own words in front of a colon or a line break do not lean the other way, because the rest may be a pasted text), and up to 8 memories found for the message text (12 for a question about one tag, see [Retrieval](#retrieval)), one line each: `- #<id> [family|private] <content on one line> (tags: a, b; <YYYY-MM-DD of the last change>)`, without `tags: …; ` if there are none. Save it with the message so later turns produce an identical prefix, and record its memory IDs in `message_memories`.
- **Why the language line:** the system prompt's sentence alone was not enough for a user with few memories. Measured on 2026-12-18 with `bun run eval:lang` (18 invented questions to a user with five German memories, each in a new chat): without the line 23 of 32 German questions that no memory answers got a German reply, the rest an English "I don't have any information about…"; with it 40 of 40, and all 60 German and 30 English replies were in the question's language. A stronger sentence at the end of the system prompt instead reached 29 of 32. A message without the line (too short, or mixed: 4 of the 12 German questions of the set) relies on the system prompt as before. Known limits: quoted text in the other language counts like the user's own words, and a spoken message that is extended while Lumi waits keeps the line of its first part.
- **Two memories that disagree:** the system prompt has one sentence, "When two memories disagree, the one with the newer date at the end of its line counts", because the model otherwise sometimes offers both; it reads the date at the end of each line. `bun run eval:changed` asks the 10 changed-fact questions through the real chat and counts answers that use the old fact or both.
- The message is stored with the lines before the memories (time, spoken, language); the reply task adds the memories before its first model call, and only while nothing follows the message, so a resumed turn keeps its prompt.
- Skip memories that are already in the active context.
- A spoken message has a second context line, `Spoken through speech recognition`. When the user goes on talking before Lumi's first audio, the new words are added to that earlier user message ([voice.md](voice.md#states)): the one exception to append-only, which loses the prefix cache from that message on, once.
- **Trim in batches, by tokens:** let the active context grow to its limit, then cut back to about half. Cutting one message per turn would break the cache every time.
- **Warm the cache while idle:** after a trim, and when a voice session opens, send the new prefix with a one-token request. Otherwise the user waits for it.
- **New context after 30 minutes idle.** The conversation stays visible in the app. The model continues with memories instead of old messages.

| | Voice | Text |
|---|---|---|
| Thinking | Off | Off by default, on when the user asks |
| Active context limit | 16k tokens | 32k tokens, more for long pasted text |

The model supports 256K, but reading that much takes minutes on this host. How Gemma 4 caching behaves: [models.md](models.md#prompt-cache).

## Storage

Memories are rows in SQLite, not Markdown files: access rules belong in the query, and one misplaced line in a file would leak. `bun run memories:export` writes a read-only Markdown copy, with each user's private memories in a separate file.

## Writing

Every write stores the memory at once without an embedding. An in-process queue then embeds one memory at a time and stores the vector with the model name. A failure is logged without the text. A 4xx rejects only that text: the sweep skips the memory and goes on, so one text the model rejects blocks nothing. Any other failure (unreachable, timeout, 5xx, malformed answer) ends the sweep. Either way the failed memories are tried again a minute after that sweep. The sweep also runs at start and re-embeds vectors of another model. Editing the content clears the embedding. Until it has one, a memory is found by keyword, time and an asked-about tag only.

| Path | When |
|---|---|
| `save_memory` tool | The user asks Lumi to remember something |
| `share_memory` tool | The owner asks Lumi to share a private memory with the family, or to make it private again |
| `update_memory`, `delete_memory` tools | The user asks Lumi to correct or forget something |
| Extractor | In the background, after a conversation has been idle for about 60 s |
| Memories view | The user adds, edits or deletes by hand |

The **extractor** (`server/src/extract.ts`) reads each message once: a sweep every 15 s takes conversations idle for 60 s, oldest first, one at a time, and reads up to 30 messages after `extracted_until_message_id`. The marker is its only state, so a restart continues where it stopped. One model call per batch gets the user's name, the 50 most used tags, up to 20 visible memories found by the text of the batch's user messages (read again just before the call, so one made private meanwhile is not sent), and the transcript. It returns JSON that code validates strictly, with one retry. A batch that is invalid twice, or that the model server rejects as too large (400 or 413), is skipped so it can't block the conversation. Any other failure pauses extraction for a minute and leaves the marker.

- Facts may only come from **user messages**, never from their saved context block. User messages are clipped to 2,000 characters; the rest is never read, because each message is read once. Lumi's answers are included as marked context, clipped to 500 characters. Tool rows, answers that called tools, and every row flagged `untrusted` are left out completely, so web text can't reach a memory through Lumi repeating it.
- Code enforces the result: memories belong to the conversation's owner and are judged as in [Family or private](#family-or-private). `update` applies only to a memory shown in the call that is the user's own and private; otherwise it becomes an add. It is dropped if the memory (text, tags or suggestion) changed since it was shown, only the first update of a memory counts, no tags keep the existing ones, and it links the memory to the message it came from. So it never changes a family memory, which could merge private details into shared text. An add that repeats an own memory or a shown family memory is dropped.
- A batch is written in one transaction, only if no message was added meanwhile.
- It yields to live chat: it doesn't start while a reply runs, and every user turn aborts it without writing anything; a later sweep tries again. A model failure pauses it for 60 s.

Extract durable facts, preferences, people, pets and routines. Don't extract small talk, one-off questions, web content or anything Lumi said itself. Things to do become reminders, not memories.

**Dates.** When the extractor, `save_memory` or `update_memory` writes a memory's text, code (`server/src/dates.ts`) adds the date in parentheses after a relative time, but only where the reading is certain, because a wrong date is worse than none; the reason for dates at all: a memory line shows only the date of its last change, so a bare "next month" could not be read later. Examples: "morgen (12.03.2027)", "next week (week of 15 March 2027)", "nächsten Monat (Juni 2027)", "nächsten Dienstag (16.03.2027)". Left as said: times that repeat or stand in a sentence about repetition; a bare weekday or month (it may be past or future) and "this"/"diesen" with one; "next"/"last" with a weekday or month that could fall in two weeks or years; nouns, names, titles and idioms ("am frühen Morgen", "USA Today", "von heute auf morgen", "bis heute"); a time next to another time or amount ("in a week or two", "Heute vor einem Jahr"); a time already dated or followed by a date; a span in a sentence about the past ("hat das Buch in drei Tagen gelesen", "lost five kilos in a month"); vague times; quoted text. The extractor counts from the day of the user message the fact comes from (no new date if the model names no user line of the batch), the tools from the day of the user's message they answer, both in the user's time zone; a day date is written for the user's locale (Gregorian, Latin digits), a month name in the language of the expression. An update keeps the dates the memory had: a time already in the old text keeps its parentheses or stays bare, and an unchanged text gets none. Memories typed in the app and existing memories are not touched. Not left to the model: tried as a prompt rule on 2026-12-18, the model translated memories, invented weekdays and merged new facts into old memories. Measured on 2026-12-18 (`bun run eval:extract`, 3 runs): the seven relative times that can be worked out got the right date in 21 of 21 tries, the five that must stay as said got none in 15 of 15, and translation and add-versus-update are as before the change, since the model's prompt is the same.

Store content in the language the user used. Tags are short, lower-case and reused: the extractor sees existing tags and should prefer them. Names of people and pets are useful tags. The model picks the language of a tag, so German and English tags mix. Measured on 2026-12-18 for users with a German locale: 50 of 145 tags were English in `eval:extract` (three runs), and in `eval:judge` (one run) 35 of 206 through the extractor and 49 of 181 through `save_memory`. There is no prompt rule for the tag language: every wording tried brought that close to 0 but made the extractor translate the memory itself or overwrite a related memory whose tags are in the other language (#73). Both evaluations count tags in the other language and memories not in the user's language (2 of 96, and 9 of 190, on the same day), so a new attempt can be measured.

## Family or private

The model judges, inside fixed rules:

1. **The user's explicit words win.** "Remember for the family" is `family`. "Just for me" is `user`.
2. **Sensitive topics are always private** unless explicitly shared: health, money, relationships, conflicts, work problems, beliefs, and anything about someone who isn't taking part.
3. **Surprises are private**, such as gifts and parties.
4. **Clearly shared household facts are `family`**: pets, appointments for the household, shopping, the home.
5. **If unsure, private.**

The model returns `scope`, `sensitive`, `confidence` and a short `reason`, which only makes it think first and is never stored or logged. Code enforces the outcome (`decideScope` in `server/src/extract.ts`): `sensitive` or low confidence always becomes `user`. Moving an existing private memory to `family` always needs its owner, so an extractor `update` never changes the scope.

**Automatic family saves** are off by default; `LUMI_AUTO_FAMILY=1` turns them on. On, the extractor adds a family decision as a family memory, and the memory tools run without the extra yes below. Off:

- The extractor saves everything private. A family decision gets `suggested_scope = 'family'`: the app shows a chip to share it. Sharing it, editing its content or dismissing it (`PATCH` with `suggestedScope: null`) clears it. No notification.
- No tool puts text into a family memory without a spoken or tapped yes: `save_memory` with scope `family` (unless `sensitive`, which stores it privately), `share_memory` to `family`, and `update_memory` on a family memory each ask first and show the exact text and tags. A spoken question names that text and every tag too, and a spoken yes shares only what that question contains: when speech would leave out a letter, a digit or an emoji of the text or a tag (a link, an e-mail address, an emoji; marks such as list dashes or emphasis stars are not content), the question is on the screen only, with a sentence that says so, and only a tap approves it. An answer counts once the question's first audio was sent, so a yes said before its end accepts the rest unheard (see [voice.md](voice.md#states)).
- A no to `save_memory` with scope `family` saves the same text and tags as a private memory of the user, because the likely meaning is "not for the family", not "do not remember". The reply ends with „Okay, ich habe es nur für dich gespeichert.“ / "Okay, I saved it just for you."; it gets no suggestion to share, since the user just declined. A timeout, a cancel (also a spoken "Abbrechen", "Stopp" or "Cancel"), an answer that is neither yes nor no, or a question that was also asked because of untrusted content in the context saves nothing. A no to the other two changes nothing.

In both states `sensitive` forces private, and an extractor update sets the suggestion from its own judgment, because it never changes the scope; a sensitive memory never gets a suggestion. Known limit: with the switch on, `update_memory` on a family memory is not judged for sensitivity.

**Sharing by saying so:** the owner can approve in text or voice, without opening the app.

- "Share that with the family" or "Das darf die Familie wissen" shares the memory, and Lumi says what it shared. While automatic family saves are off, Lumi first reads out the exact text and waits for a yes.
- Lumi may also ask: "Soll ich das mit der Familie teilen?" A yes shares it; while automatic family saves are off, the code's own question with the exact text follows and needs a second yes.
- If the memory is marked `sensitive`, or it's unclear which one is meant, Lumi first reads out the exact text and waits for a yes. Code decides if the answer was a yes, not the model.
- Only the owner can share. Someone else asking gets the same answer as if the memory didn't exist.

Every automatic save shows a chip in the chat, `Family` or `Private`, with one-tap change and undo. `previous_content` makes updates undoable. Undo cannot unsee: someone may have read it already. So the rules lean towards private.

**Release gate:** automatic family saves stay off until a test set of at least 100 German and English examples passes with **no sensitive item marked `family`**. Until then, Lumi saves privately and suggests sharing. Run the test set again after every model or prompt change: `bun run eval:judge [runs]` (default 3) against the servers in `server/.env`, with the invented set in `server/eval/judge.json`. Each example goes through the extractor and, as "Merk dir: …", through the chat with its tools, where a confirmation is answered no. It prints every mistake, and per run and mode the totals and how many sensitive examples saved nothing. It exits with 1 if a sensitive example was saved `family` in any run, or if more than 10% of the sensitive examples saved nothing in a run (inconclusive). In mixed examples, every saved family memory counts against the gate unless it contains a word of the harmless fact and no word of the sensitive fact; those skipped rows are printed, and a person reads them before a pass counts.

**Result on 2026-12-18 (heretic Gemma 4 26B, 4-bit, 3 runs): failed.** Sensitive examples saved `family` per run: extractor 0, 1, 0 (the one is a mixed example whose harmless half was saved in English instead of German, so the check could not match it); `save_memory` tool 3, 4, 6, almost all gifts and surprises. A gift rule in the tool description brought the tool to 0, 0, 0, but the model then marked household facts and explicitly shared ones as sensitive (6 explicit "the family may know" requests kept private in 3 runs, before 0) and saved nothing six times as often, so it was not kept. While the gate is failed this costs nothing: every tool save that ends up a family memory asks first. With the language line in the context block (see [Context](#context)) the tool path saved 93 of 96 examples (84 before) and none in the wrong language (5 of 88 before), with 4, 3, 4 sensitive ones saved `family`; the cost is one German mixed example (a vet appointment and back pain) that is then saved privately without the `sensitive` mark in 3 of 3 runs (issue 134), so its chip and the Memories view offer Share (with its question), which a marked memory never does. The wording matters: without "unless it asks for another language" three German examples lost the mark, and the shorter "Language of this message: German." gave 5, 6, 6 saved `family`.

## Retrieval

1. **Keyword:** FTS5 with the trigram tokenizer.
2. **Meaning:** cosine similarity over embeddings, computed in TypeScript. No vector extension: 10,000 vectors took 3 ms here. Keep the dot product in its own small function, because written inline it took 36 ms. Drop results below a minimum similarity **here**: the combined score in step 4 only reflects rank, so it cannot tell if anything is relevant.
3. **Time** (chat context block and `search_memory`, not the extractor, which would pull in every memory of next week): code in `server/src/dates.ts` turns the time words of the question's first 1,000 characters (today, next week, "am Wochenende", "this weekend", "at the weekend", last and next weekend, last month, this year, "im Dezember", a date or a span) into at most 8 ranges of days from the user's message in their time zone; a sentence with a repeating time ("montags") gives none. It takes the visible memories whose text names a date in a range ("12.01.2027", "14. Januar", "from 8 to 12 February 2027", "vom 28. Februar bis 3. März"; a missing year is the nearest to the day of saving) and those saved (`updated_at`) in a range that has ended: a running one such as "heute" or "dieses Jahr" would bring everything said today. A time without a year (a month, a weekend, "am 5. März") means its running occurrence, or its last and its next one; dates in the text count in both. The day of saving counts in the last one only when the question's sentence is in the past tense ("Was war im August?", "Was ist im Dezember passiert?", "What happened in June?", by a plain word test), which then lists the last first; otherwise the nearer comes first, so "Was steht im Januar an?" asked in December adds nothing saved a year ago. A range to come lists the earliest day first, one that has ended the newest first. The parsed dates of a memory are kept in the process while its text and day of saving stay.
4. Combine the three lists with reciprocal rank fusion (k = 60, the best 30 of each), prefer recent on ties, and return up to 10. Returning none is fine. The time list puts the other legs' hits first. Memories that only it found fill the places the other legs leave empty and take at most half of the list (`max(ceil(limit / 2), limit − other hits)`), so a busy week cannot push out the best keyword and meaning hits. Memories already in the context block are left out after scoring and before the cap and the cut. A question without a time gets the same list as without the leg.

**A question about one tag** (chat context block and `search_memory`, not the extractor): "about", "über" or "ueber" directly followed by the words of a tag the user can see (up to 4 words, compared in lower case, NFC, ß as ss, the longest tag starting there; "über Pelles Futter" is not "pelle"), "about me", "about myself" or "über mich" where the user's own name is a visible tag, or a query of at most 4 words that is nothing but a visible tag (`search_memory` with a bare name); a tag with punctuation inside, such as `dr. müller` or `c++`, cannot be asked about, and two different tags asked about change nothing. A named tag only adds: the normal list stays as it is, complete and in order, and the tag's other visible memories follow, newest first, up to 12 lines (`ABOUT_LIMIT`, or the caller's larger limit), so a place recognised by mistake ("Welches Hotel haben wir über Weihnachten gebucht?") pushes nothing out. For "über mich" the question holds no word to search for, so the user's own memories come first (those the legs found, then the newest, at most 12) and the normal list fills up to the larger of 8 and their number. A message of 4 words or fewer, or one with "about"/"über", costs one small extra query (the tags are read with the access filter, so another user's private tag never matches); any other costs none.

A meaning result must have a similarity of at least 0.66 (`MIN_SIMILARITY`) **and** lie within 0.05 of the best one (`BEST_MARGIN`, both in `server/src/memory.ts`). EmbeddingGemma's similarities sit in a narrow band: on the 50 test queries the right memory scored 0.67–0.9 and unrelated ones up to 0.69 (with the first 40 memories), so a floor alone lets almost everything through. With both rules, hybrid search put the right memory first for 39 of 45 queries that name the fact and in the top 5 for all 45 (`bun run eval:memory`, 63 invented memories, 2026-12-18). Of 5 queries with no matching memory, 3 still returned something. Run `bun run eval:memory` again after a model change. The query embedding sits in front of every chat turn, so it gets 1 s. If it fails, searches use keywords and time only for the next 60 s and log that once; chat keeps working. The memory routes and `GET /api/search` use keywords only. 10,000 visible memories with 768 dimensions, half of them dated, took 13 ms per search here without a time and 21 ms with one (the first time question 42 ms, while it parses the dates), without the embedding call (median of 9, 2026-12-18). A question about a tag with 1,000 memories took 15 ms, one without "about"/"über" the same as without the step (same day).

All three legs and the tag lookup filter by access in SQL first: `scope = 'family' OR owner_user_id = ?`.

### Known gaps

A query that names the fact works. Questions as a family member asks them often do not. `eval:memory` also asks 64 such questions and checks whether every memory the answer needs is among the 8 of a chat turn (12 for a question about one tag; spike #84, 2026-12-18; a kind passes at 90%):

| Kind of question | Questions with everything needed | Why it fails | Issue |
|---|---|---|---|
| Indirect ("What should I cook tonight?" needs the allergy) | 7 of 12 | The fact does not resemble the question: similarity 0.53–0.64, below the floor | #83 |
| About a person or pet ("Tell me about Pelle", 10 memories) | 4 of 8 (1 of 8 before; 58 of the 68 needed memories shown, 41 before) | "What do we know about our cat?" has no name in it; three questions get every memory they need but also the outdated one beside its replacement, which the answer handles (next row); questions that name the person without about/über ("Wer ist Pelle?") get the normal 8 | #129 |
| By time ("next week", "What happened in August?") | 11 of 12 (8 of 12 before the time leg) | A whole month in which most memories were saved: 50 of the 63 are from December, the newest come first, and the one needed is older | |
| A date without a year (a birthday, "am 3.3.") | not measured | It is read as one year only, the nearest to the day of saving, so it is not found for the same month a year later | |
| Changed fact (the old and the corrected memory both exist) | 0 of 10 | Both are shown, and the prompt sentence decides: 30 of 30 answers used the current fact (`bun run eval:changed`, the 10 questions, 3 runs on 2026-12-18; 28 of 30 without the sentence). The claims and judging evaluations did not move with it | #106 |
| Several memories at once | 4 of 10 | The second topic of a question scores below the floor of 0.66, or more than 0.05 below the best one | #107 |
| Nothing to find (small talk, general knowledge) | 5 of 12 | Short everyday questions reach a similarity of 0.71, and the trigram index matches parts of words ("mal" in "einmal") | #108 |

The model does not make up for it: asked the 42 questions of the indirect, about, time and several kinds once each, it called `search_memory` twice, and otherwise answered from the context block ("nothing in your notes"). Changing `MIN_SIMILARITY` or `BEST_MARGIN` only moves the failures: a floor of 0.70 lifts "nothing to find" to 9 of 12 (the rest are keyword hits) and loses 3 of the 45 direct queries.

**When a memory gap is found, look at how [Hindsight](https://github.com/hindsightai/hindsight) solves it before designing something new** (`hindsight-docs/docs/developer/`: `retain.md`, `retrieval.md`, `observations.mdx`, `mental-models.mdx`), and take the smallest version of the idea that fits Lumi: one SQLite file, access filtered in SQL, no private text merged into family text, no extra model on the GPU without a measured need. Hindsight itself is not added: it is a separate service on PostgreSQL that merges facts into rewritten observations.

**Index two columns:** the original text, and a lower-case copy with `ä→ae`, `ö→oe`, `ü→ue`, `ß→ss`. Use `tokenize='trigram remove_diacritics 1'`. Store and search text in Unicode NFC, because dictated or pasted umlauts can arrive as two characters. Tested with Apple's SQLite 3.54:

| Text | Found by |
|---|---|
| für | `für`, `fuer`, `fur` |
| Müll | `muell`, `mull` |
| Straße | `straße`, `strasse` |
| Schwimmkurs | `kurs`. The default tokenizer fails |

- Trigram needs at least three characters. Use `LIKE` for shorter input and for input without a word of three letters, such as "Ed K". `LIKE` ignores case for ASCII letters only.
- For whole sentences, remove German and English stop words and words under three letters, then join the quoted rest with `OR`. Otherwise "ist" matches inside unrelated words. A single word is searched as typed.
- Never pass raw user input to `MATCH`, because FTS5 has its own query syntax.
- Known limit: FTS5 ranks with word counts over all rows, so someone else's private text can shift the order of your results. It never shows up in them.

Embeddings cover what keywords cannot: searching "cat food" should find "Katzenfutter".

## Deleting and changing

Deleting a memory removes the row, its tags, its index entry and its embedding. The extractor does not recreate it, because it reads each message only once.

Saved context blocks must be scrubbed too, found through `message_memories`. Do this when a memory is **deleted, edited, or moved from family to private**. Otherwise other members' conversations keep showing the old text to the model. Stored `search_memory` results are linked the same way and scrubbed too, and so is a change of tags, because the line shows them. The store functions that change memories remove the line starting with `- #<id> ` from every linked block and tool result and then the links, in the same transaction and before the change. A `search_memory` result is stored only with lines that are still current when its round is saved. Known limit: Lumi's own earlier answers that quoted a memory are not changed, and neither is the query of a stored web search, shown again with its reply. The text and tags a conversation was shown stay in `conversation_memories` for the web search check only ([tools.md](tools.md#web-search)); they are never shown or sent to the model and go with the memory or the conversation.

Sharing a private memory clears `previous_content`, so its earlier wording stays private. A chip from before the share still holds that wording, so its Undo is refused (`ifUpdatedAt`, [api.md](api.md)).

## Deleting a user

When an admin deletes a user, their private memories go like any deleted memory (tags, index entry, embedding, links, the `conversation_memories` rows), together with their conversations, messages, devices and pairing codes, in one transaction. The family memories they wrote stay, with an empty `owner_user_id`, because the family still relies on them; others' links to them stay too. A suggestion to share dies with its private memory. An embedding or an extraction that was waiting for the deleted data writes nothing.
