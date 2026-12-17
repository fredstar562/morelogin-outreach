# SOP: LinkedIn campaigns through MoreLogin

A LinkedIn automation tool your whole team runs from Claude Code. It sends **connection** or **InMail** campaigns
from MoreLogin profiles in the background, behaves like a person, stays inside each account's limits, rotates
InMails across Sales Navigator contracts, answers or drafts replies from your Conversation Flow, and keeps a
Campaign sheet and a Tracking sheet in Google Sheets.

The easy way: open this folder in Claude Code and type `/outreach`. The agent asks for everything below and does
the setup. `/outreach-status` and `/outreach-replies` check in later. This document is what the agent follows.

---

## 1. One-time setup (per computer)

| Step | What to do |
|---|---|
| 1 | Install Node 22.5+ and Claude Code. |
| 2 | `git clone https://github.com/fredstar562/morelogin-outreach && cd morelogin-outreach && ./setup.sh` |
| 3 | MoreLogin desktop app open and logged in. It must stay open while campaigns run. |
| 4 | Every sending profile: open LinkedIn in that MoreLogin profile **yourself** and sign in. The tool never logs in. |
| 5 | `.env`: add `ANTHROPIC_API_KEY` (cheap, fast replies). Optional: Google service account, Slack / Telegram / ntfy. |
| 6 | `claude` in the folder, then `/outreach`. |

## 2. Cost

| What | Cost |
|---|---|
| Sending, follow-ups, inbox checks, sheet updates | $0: plain code, no AI |
| Reading + answering a reply (Haiku 4.5 via API key) | about 1 to 3 cents each |
| One account for 30 days (about 50 replies) | about $1 to $3 |

`npm run cost` shows the real spend per account (every AI call is logged). Without an API key the tool falls back
to `claude -p`, which works but is slower and several times more expensive per reply (it also sends Claude
Code's own instructions); in testing it cost about 7 cents a reply.

## 3. How a pass works

The daemon (`npm run service -- install`) wakes every ~20 minutes (randomised), and for each sending profile, in
random order (sometimes one sits a pass out):

1. Opens the profile **headless** through the MoreLogin Local API (nothing appears on screen) and attaches over CDP.
2. Checks it is signed in (session cookie). Logged out or any checkpoint: the profile is paused and you're notified.
3. Sometimes scrolls the feed for half a minute first, like a person opening LinkedIn.
4. Reads the LinkedIn inbox for replies from campaign leads only (other threads are never opened).
5. **InMail campaigns:** for each Sales Navigator contract on the seat (most credits first): switch to it on
   `/sales/contract-chooser`, read its credits on `/sales/settings`, read its Sales Nav inbox, then send due InMails
   and follow-ups from that contract until its daily number or its credits run out, then move to the next contract.
6. **Connection campaigns:** checks who accepted, sends due connection requests and messages.
7. Updates the Tracking sheet (and CSVs) after the pass. Pulls the Campaign sheet first, so edits there apply.

Steps only go out Monday to Friday, 9am to 6pm in the **lead's** timezone (guessed from location). Replies are
read any time.

## 4. Limits (what each account may do)

Each profile has a **stage**, taken from (first match wins):
1. the **Accounts** tab of the Campaign sheet ("Stage override"),
2. a `stage:<name>` tag in the profile's MoreLogin note,
3. the last stage word in the MoreLogin note: `New Profile / Optimise / To Verify / Needs Connections` = warmup,
   `Monitoring` = monitoring, `Active / Sending` = active, `Paused / Restricted` = paused,
4. otherwise `DEFAULT_STAGE` (monitoring).

| Stage | Connects/day | Connects/week | Messages/day | InMails/day per contract |
|---|---|---|---|---|
| warmup | 5, +1 per day since first seen, max 15 | 50 | 10 | 3 |
| monitoring | 10 | 70 | 25 | 10 |
| active | 20 | 100 | 40 | 20 |
| paused | 0 | 0 | 0 | 0 |

On top of that (all in `config.json`):
- Daily numbers wobble by ±20% (seeded per day and profile), and about 1 day in 12 is a quiet day (30%).
- Connects stop when pending invites pass 700 (withdraw old ones), and for 7 days after LinkedIn shows the weekly limit.
- InMails stop on a contract when its credits hit 0. Credits come back when LinkedIn refunds answered InMails.
- 1 to 3 minutes between actions, at most 12 actions per profile per pass, human typing speed, never pasted.
- Per-account overrides (Connects/day, Messages/day, InMails/day, Active yes/no) on the Accounts tab.

`npm run status -- <campaign>` shows each profile's stage and what is left today. `npm run seats -- <campaign>`
re-reads logins, contracts, credits and pending invites (read-only).

## 5. Campaign types

### Connections
`connect` (note optional, max 300 characters) then `message` steps, each `delay_days` after the previous one (the
first message counts from acceptance). Requests not accepted in 21 days are dropped.

### InMails (Sales Navigator)
- Step 1 is `inmail` (subject + text, or A/B `variants`). It costs a credit unless the lead has an Open Profile.
- `also_connect: true` sends a connection request right after the InMail. Once they accept, follow-ups go as free
  LinkedIn messages.
- Later steps are `follow_up` with `day` (days after the InMail). A follow-up only goes if it is **free** (Open
  Profile, accepted connection, or a thread that is already open). If it would cost a credit it is skipped, unless
  the step has `"paid": true`.
- Profiles with several Sales Nav contracts: every contract is its own sender. Leads are split by contract at import,
  and each lead stays on the contract that sent its first InMail, so the thread and follow-ups stay together.

## 6. The two Google Sheets

**Campaign sheet** (people edit it; the daemon reads it every pass):

| Tab | Holds |
|---|---|
| Campaign | name, type, offer, goal, booking link, sender group |
| Segments | segment, who, match rule, reply mode, extra guidance, lead count |
| Messages | segment, step, variant (A/B), type, day, subject, message, uses credit, also connect |
| Conversation Flow | case id, when they say, reply to send (segment `*` = all segments) |
| Lead Lists | segment, source, count, notes |
| Accounts | profile, stage override, daily overrides, active yes/no, MoreLogin note |
| Profile Checklist | one row per profile, ☐/✅ per item (banner, photo, headline, ...) |

**Tracking sheet** (the engine writes it; add your own columns to the right, they are kept):

| Tab | Holds |
|---|---|
| Positive Replies | received, account, license, prospect, LinkedIn URL, reply, case, thread link, segment, version |
| Leads | every lead: status, step, next action, account, license, version, last sent, replied, case |
| Daily Log | per day, account and license: connects, accepted, InMails, free messages, replies, positives |
| Accounts | stage, today's numbers, credits, pending invites, logged in, paused, AI cost (30 days) |
| Booked | you add booked calls here; those leads stop getting follow-ups |
| Do Not Contact | opt-outs land here; add anyone you want excluded |

Setup: create a Google Cloud service account, make a JSON key, put its path in `GOOGLE_SERVICE_ACCOUNT_FILE`, and
share a Drive folder (best: in a Shared Drive) with the service account's email as Editor
(`GOOGLE_DRIVE_FOLDER_ID`). Then `npm run sheets -- init <campaign>`. You can also create the two sheets yourself,
share them with that email and run `sheets init <campaign> <campaign-sheet-url> <tracking-sheet-url>`.
Without Google set up, `npm run sheets -- csv <campaign>` writes every tab as CSV in `campaigns/<name>/sheets/`.

## 7. Replies

Every reply from a campaign lead:
1. is matched to the lead (Sales Nav lead id, profile slug or name),
2. is read by the AI against the segment's **Conversation Flow**, picking one case (positive, price, send info,
   not now, ...) and flagging positives,
3. is handled per segment `on_reply.mode`: `notify` (tell me), `draft` (tell me + the scripted answer), `auto`
   (send the scripted answer after 1 to 3 minutes; anything the flow doesn't cover is only notified),
4. triggers a notification (macOS + `replies.md`, plus Slack / Telegram / ntfy if set), and lands in the Tracking
   sheet. Positive replies are listed on **Positive Replies**,
5. is put back to **unread** in Sales Nav unless it was auto-answered, so the team sees where to respond.

"Not interested", "remove me" and similar become do-not-contact. Nothing that isn't in the flow or the offer is
ever said.

## 8. Commands

| Command | Does |
|---|---|
| `npm run profiles -- [group]` | MoreLogin profiles with their stage and note |
| `npm run seats -- <campaign>` / `-- --group "<group>"` | live read-only scan: login, contracts, credits, pending invites |
| `npm run import -- <campaign>` | load the campaign's CSVs (split across profiles / contracts) |
| `npm run plan -- <campaign> [n]` | preview exact messages, versions and credit needs |
| `npm run test:live -- <campaign>` | live read-only checks incl. the InMail composer (opened and closed, nothing typed) |
| `npm run run -- <campaign> --dry [--now]` | full pass without sending (`--now` ignores office hours) |
| `npm run run -- <campaign> [--only A,B]` | one real pass |
| `npm run service -- install <campaign>` | run in the background (launchd), survives restarts |
| `npm run service -- uninstall` / `status` | stop / check |
| `npm run status -- <campaign>` | funnel, today's limits per profile, latest replies |
| `npm run replies -- <campaign>` | positive replies table + CSV |
| `npm run cost -- [days]` | AI spend per account |
| `npm run sheets -- init/push/pull/csv <campaign>` | Google Sheets |
| `npm run sn-replies -- "<group>"` | one-off: read every unread Sales Nav reply on a group, contract by contract, put them back to unread |
| `npm test` | offline checks |

## 9. campaign.json

```jsonc
{
  "name": "nonprofit-eds",
  "type": "inmail",                          // or "connections"
  "offer": "One line on what you offer (the reply AI reads it)",
  "goal": "a reply, then a 30 minute call",
  "booking_link": "https://cal.com/you/30min",
  "sender_group": "My Sales Nav group",       // every MoreLogin profile in this group (or "senders": [names])
  "default_segment": "everyone",
  "flow": [ { "id": "positive", "when": "they reply interested", "reply": "Glad that landed, {first_name}..." } ],
  "segments": [{
    "id": "everyone",
    "match": { "title": ["executive director"] },          // optional; a `segment` CSV column overrides it
    "sequence": [
      { "type": "inmail", "also_connect": true, "variants": [
        { "label": "A", "subject": "Funders who fit {company|your work}", "text": "Hi {first_name}, ..." },
        { "label": "B", "subject": "Your board and your target funders", "text": "Hi {first_name}, ..." } ] },
      { "type": "follow_up", "day": 3, "text": "..." },
      { "type": "follow_up", "day": 13, "paid": true, "text": "..." }
    ],
    "on_reply": { "mode": "draft", "guidance": "optional extra rules" }
  }],
  "accounts": { "Profile name": { "stage": "warmup", "inmails": 5, "active": true } },
  "profile_checklist": ["Banner", "Photo", "Headline"],
  "sheets": { "campaign": "<sheet id>", "tracking": "<sheet id>" }   // written by `sheets init`
}
```
Placeholders: `{first_name}`, `{company}`, `{title}`, any CSV column, `{company|fallback}`, `{a|b|c}` spintax.
Lead CSV columns: a profile URL (`linkedin_url`, `profile_url`, ...; InMail campaigns also take Sales Nav
`/sales/lead/` URLs), name or first/last name, company, title, location, optional `segment`.

## 10. MoreLogin Local API

The MoreLogin app serves `http://127.0.0.1:40000` while logged in. Every call is a `POST` with JSON and returns
`{ "code": 0, "data": ... }`.

| Endpoint | Body | Used for |
|---|---|---|
| `/api/env/page` | `{ "pageNo": 1, "pageSize": 100 }` | profiles: `id`, `envName`, `groupName`, `envRemark` (the note) |
| `/api/env/status` | `{ "envId": "<id>" }` | `localStatus`, `debugPort` |
| `/api/env/start` | `{ "envId": "<id>", "isHeadless": true }` | open a profile without a window |
| `/api/env/close` | `{ "envId": "<id>" }` | close a profile we opened |

`debugPort` changes on every start and can be stale for a stopped profile: the code only trusts a port that
answers. Code 19123 "Environment locked" = the profile is open on another computer. Each open profile uses about
700 MB of RAM; profiles are worked one at a time.

## 11. Troubleshooting

| Symptom | Fix |
|---|---|
| `NEEDS A HUMAN: login page` / "logged out" | Open that MoreLogin profile, sign in to LinkedIn (and Sales Nav) by hand. The profile un-pauses after a day, or clear `paused_until` with `seats`. |
| `no Sales Navigator` | That seat has no Sales Nav licence. It can only run connection campaigns. |
| Nothing sends | Outside 9 to 6 in the lead's timezone, a quiet day, limits used up (`status`), or the profile is paused. |
| `open elsewhere (locked)` | The profile is open on another machine or in the MoreLogin window. Close it there. |
| Replies slow / `claude` timeouts | Add `ANTHROPIC_API_KEY` to `.env`. |
| LinkedIn changed a page | Run `test:live` and `run --dry --now`; the log names the step that failed. Selectors live in `src/linkedin.js` and `src/salesnav.js`. |
