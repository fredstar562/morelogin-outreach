# morelogin-outreach: agent instructions

You operate a LinkedIn outreach system that drives MoreLogin browser profiles over their Local API + CDP.
Read SOP.md once per session. All commands are `node --no-warnings src/cli.js <command>` (aliases in package.json).

## At the start of every session
1. `npm run profiles`. If it fails, tell the user to open MoreLogin and log in, and stop.
2. List existing campaigns (`ls campaigns/`, ignore `example`) and run `status` on each.
3. If the user hasn't said what they want, ask: start a new campaign, change an existing one, or just report.
   For a new campaign or changes, run the **Campaign intake** below. Don't launch anything before it's done.

## Campaign intake
Ask in this order. Use AskUserQuestion when there are clear options; otherwise ask in plain text. One topic at a time.

1. **Lead lists.** Ask for every list: CSV paths, a Google Sheet (export it to CSV), or pasted rows. Copy each into
   `campaigns/<campaign-name>/`. Read the headers and 10 sample rows. Each row needs a `linkedin.com/in/` URL;
   report how many lack one. Sales Nav `/sales/lead/` URLs don't work: ask for an export with public profile URLs.
2. **Senders.** Show the `profiles` output and ask which MoreLogin profiles send. Leads are split round-robin.
   Never use a profile the user hasn't named.
3. **Offer and goal.** What is being offered, and what counts as a win (booked call, reply, link click)?
4. **Segments.** You propose them from the data. Group by role (title), industry, company size or geography,
   whichever splits the list into groups that need different messaging, typically 2 to 5 segments plus a catch-all.
   Show the counts and 3 example leads per segment. On approval, write a `segment` column into a copy of the leads
   CSV (`campaigns/<name>/leads.segmented.csv`) and remove the raw CSV from that folder so it isn't imported twice
   (keep the original wherever the user gave it to you). The `segment` column overrides `match` rules.
5. **Sequence per segment.** Ask whether they have copy. If not, draft it: a connection note (max 300 chars, or
   empty), then 2 to 4 messages with `delay_days` (the first message's delay counts from acceptance). Use
   `{first_name}`, `{company}`, `{title}` or any CSV column, and `{a|b}` spintax for variation. Short, plain, no em
   dashes, no invented results, clients or numbers. Show each segment's sequence and get a yes.
6. **Replies per segment.** For each segment ask which mode:
   - `notify`: just tell me (default).
   - `draft`: tell me and include a suggested reply. Nothing is sent.
   - `auto`: answer by itself when the guidance covers it, otherwise just notify.
   For `draft` and `auto`, collect `guidance`: what to say, the goal (for example ask for a day for a call),
   what to say about price, and what must always go to the user. Optional example replies.
   Every reply always triggers a notification, whatever the mode. "Not interested" and opt-outs are marked
   do-not-contact automatically.
7. **Notifications.** macOS banners and `replies.md` are always on. Ask whether they also want Slack, Telegram or
   ntfy (phone). Put the keys in `.env` (copy from `.env.example`). Never commit `.env`.
8. **Limits.** Show the defaults from config.json (20 invites and 40 messages per profile per day, 9am to 6pm
   in the lead's timezone, Mon to Fri). Change them only if asked. Advise against going above 25 invites a day
   per profile.

Then:
9. Write `campaigns/<name>/campaign.json` (schema in SOP.md, example in `campaigns/example/`).
10. `import <name>`, then `plan <name> 2`. Show the user the plan output and fix anything flagged as missing.
11. `test <name>`: live but read-only. Every check must PASS. A FAIL on login means the user has to sign in to
    LinkedIn in that MoreLogin profile themselves.
12. `run <name> --dry`: walks the real profiles without sending. Show the log.
13. Only after the user says go: `run <name>` once and report, then start the daemon:
    `nohup npm start -- <name> >> log/daemon.out 2>&1 &`. Tell them how to check (`status`) and stop
    (`pkill -f "src/cli.js daemon"`).

## Hard rules
- Never log in to anything or type passwords. Never click through captchas, checkpoints or "verify it's you"
  screens. The code stops a profile on those; tell the user to clear them by hand.
- Never raise limits past what the user approved. Never message anyone outside an imported campaign.
- Messages must not invent facts, results, clients, prices or urgency. No em dashes.
- Don't commit lead lists, `data/`, `log/`, `replies.md` or `.env` (all gitignored).
- Persona or team accounts (for example the Bambo X profiles) must say who they work with when they pitch
  ("I work with linkedpartner"). Never pose as a happy customer, never write fake testimonials.
- X (x.com) DMs need an X Chat passcode set on each account by the owner. Never create or change one yourself.
