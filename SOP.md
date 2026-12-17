# SOP: LinkedIn outreach through MoreLogin

How to run cold LinkedIn outreach from one or more MoreLogin profiles, segment lead lists, run a
connect + message sequence, and get told every time someone replies.

The quickest way is to open this folder in Claude Code and type `/outreach`. The agent asks for everything below
and does the setup for you. This document is what it follows, and what you follow if you run it by hand.

---

## 1. One-time setup

| Step | What to do |
|---|---|
| 1 | Install Node 22.5 or newer (`node -v`). |
| 2 | `git clone` this repo, then `npm install`. |
| 3 | Open the MoreLogin desktop app and log in. It must stay open while outreach runs. |
| 4 | In each MoreLogin profile you'll send from, open LinkedIn **yourself** and sign in. The system never logs in. |
| 5 | `npm run profiles` should list your MoreLogin profiles. If it says 401, MoreLogin isn't logged in. |
| 6 | Optional phone alerts: `cp .env.example .env` and fill in Slack, Telegram or ntfy. |
| 7 | Optional auto replies: install Claude Code and log in (`claude` on the PATH). |

## 2. The MoreLogin Local API

While the MoreLogin app is open and logged in, it serves a local API at `http://127.0.0.1:40000`. Every call is a
`POST` with a JSON body. A successful response looks like `{ "code": 0, "data": ... }`.

| Endpoint | Body | Returns | Used for |
|---|---|---|---|
| `/api/env/page` | `{ "pageNo": 1, "pageSize": 100 }` | `dataList[]` with `id`, `envName`, `groupName` | Listing profiles (`npm run profiles`) |
| `/api/env/status` | `{ "envId": "<id>" }` | `localStatus` (`running`/`stopped`), `debugPort` | Is the profile open, and on which port |
| `/api/env/start` | `{ "envId": "<id>" }` | `debugPort` | Opening a profile |
| `/api/env/close` | `{ "envId": "<id>" }` | | Closing a profile we opened |

```bash
curl -s -X POST http://127.0.0.1:40000/api/env/page -H 'Content-Type: application/json' -d '{"pageNo":1,"pageSize":20}'
curl -s -X POST http://127.0.0.1:40000/api/env/status -H 'Content-Type: application/json' -d '{"envId":"2090463734710996992"}'
```

Once a profile is running, its `debugPort` is a Chrome DevTools Protocol endpoint. The code attaches with
Playwright (`chromium.connectOverCDP('http://127.0.0.1:<port>')`). It then opens its **own window, minimised**, so
it never steals focus or touches the tabs you have open. It closes only that window when done, and closes the
profile only if it opened it.

Notes:
- `debugPort` changes every time a profile starts. Always read it from `/api/env/status`, never hard-code it.
- A 401 means the MoreLogin app is logged out. "Kernel does not exist" (Linux client) means the profile has never
  been started from the app UI. Press Start once by hand.
- Each open profile uses about 700 MB of RAM. Senders are processed one at a time.

## 3. Campaign files

A campaign is a folder `campaigns/<name>/` with a `campaign.json` and one or more lead CSVs.
Campaign folders are gitignored apart from `example/`.

### Lead CSV
Any export works (Sales Nav via a scraper, Apollo, Clay, PhantomBuster, a sheet). Recognised columns (case and
spacing don't matter):

| Field | Accepted column names |
|---|---|
| Profile URL (required) | `profile_url`, `linkedin_url`, `linkedin`, `linkedin_profile`, `person_linkedin_url`, `url` |
| Name | `name`, `full_name`, or `first_name` + `last_name` |
| Company | `company`, `company_name`, `organization`, `current_company` |
| Title | `title`, `job_title`, `headline`, `position` |
| Location | `location`, `city`, `country`, `region` (used to guess the lead's timezone) |
| Industry | `industry`, `company_industry` |
| Segment (optional) | `segment`: overrides the match rules |

Every other column is kept and can be used as a `{placeholder}` in messages. The URL must be a public
`linkedin.com/in/...` URL. Sales Nav `/sales/lead/` URLs are skipped.

### campaign.json
```jsonc
{
  "name": "q1-agencies",
  "offer": "One line on what you're offering (the reply writer reads this)",
  "senders": ["Freddie", "Profile 2"],        // MoreLogin profile names or ids; leads are split round-robin
  "default_segment": "everyone-else",         // where leads matching no rule go (omit to skip them)
  "segments": [
    {
      "id": "agency-founders",
      "match": { "title": ["founder", "owner"], "industry": ["marketing"] },  // substring, any-of per field, all fields
      "sequence": [
        { "type": "connect", "note": "Hi {first_name}, ..." },             // note optional, max 300 chars
        { "type": "message", "delay_days": 1, "text": "Thanks for connecting {first_name} ..." },  // days after acceptance
        { "type": "message", "delay_days": 3, "text": "{Quick|Short} follow up ..." }             // days after previous message
      ],
      "on_reply": {
        "mode": "notify | draft | auto",
        "guidance": "What to say, the goal, what to say about price, what must come to me",
        "examples": ["Would Thursday or Friday work for 15 mins?"]
      }
    }
  ]
}
```

Template rules: `{first_name}`, `{name}`, `{company}`, `{title}`, `{location}` or any CSV column; `{first_name|there}`
gives a fallback; `{a|b|c}` picks one at random. A lead with an empty placeholder and no fallback is skipped, not
sent a broken message.

A sequence can start with a `message` instead of `connect`. Then it only works for leads who are already
1st-degree connections; the others are skipped.

## 4. Running a campaign

```bash
npm run import -- q1-agencies          # load the CSVs, assign segments + senders (safe to re-run; dupes ignored)
npm run plan -- q1-agencies 2          # preview counts and the exact messages for 2 leads per segment
npm run test:live -- q1-agencies       # live, read-only: MoreLogin, LinkedIn login, inbox, a lead profile, a test alert
npm run run -- q1-agencies --dry    # walks real profiles, decides everything, sends nothing
npm run run -- q1-agencies             # one real pass
nohup npm start -- q1-agencies >> log/daemon.out 2>&1 &   # keep going: a pass every ~15 min
npm run status -- q1-agencies          # funnel per segment + latest replies
pkill -f "src/cli.js daemon"           # stop
```

What one pass does for each sender profile, in this order:
1. **Replies.** Opens the unread inbox. Unread threads from campaign leads are opened and read. Threads from
   anyone else are left unread. Each new reply stops that lead's sequence, then runs the segment's reply mode and
   sends you a notification.
2. **Accepted invites.** Checks "recent connections" (one page load). Accepted leads move to `connected`, and
   their first message is scheduled `delay_days` later.
3. **Due steps.** Sends invites and messages that are due. Each lead gets them only inside the send hours in their
   own timezone. Every action is spaced 60 to 180 s apart, typed with human-paced keystrokes, and counted against
   the profile's daily limits. Before every message, it re-reads the conversation; if they already replied, it
   doesn't send and treats it as a reply.

Lead states: `queued` → `invited` → `connected` → `done` (sequence finished), or `replied`, `do_not_contact`,
`skipped` (bad data), `failed` (see the `error` column). Invites not accepted after 21 days end as `done`.

## 5. Replies and notifications

Every reply from a campaign lead triggers a notification, whatever the mode:
- macOS banner with a sound (always)
- appended to `replies.md` (always)
- Slack, Telegram and/or ntfy if set in `.env`

| Mode | What happens |
|---|---|
| `notify` | You get the reply text and a link to their profile. You answer yourself. |
| `draft` | Same, plus a suggested reply written from your `guidance`. Nothing is sent. |
| `auto` | If the guidance clearly covers it, the reply is sent after 1 to 3 min and you're told what was sent. Questions the guidance doesn't cover, objections, hostility or anything unclear come to you instead. |

"Not interested", "unsubscribe", "stop messaging me" and similar always mark the lead `do_not_contact`. They are
never auto-answered. Drafts and auto replies use the Claude CLI (`claude -p`), and they are told never to invent
facts, prices, results or promises.

Note: reply detection reads **unread** threads. If you open a reply on your phone first, that pass won't see it.
The next sequence step for that lead still won't go out, because each message re-checks the thread first.

## 6. Safety rules (enforced in code)

- Never logs in, never types passwords. Any login page, checkpoint, captcha or "unusual activity" screen stops that
  profile for the pass and notifies you.
- LinkedIn's weekly invitation limit stops invites on that profile and notifies you.
- Default limits per profile per day: 20 invites, 40 messages, 15 actions per pass. Set in `config.json`.
- Sends only Mon to Fri, 9am to 6pm in the lead's timezone (guessed from location; default `America/New_York`).
- Never sends the same message twice in a row and never messages someone who has replied. Never messages anyone not
  in a campaign.

Recommended ramp for a new or quiet profile: 5 to 10 invites a day in week 1, 15 in week 2, then 20.
Keep an acceptance rate above 30%. If it drops, tighten the segment or improve the note.

## 7. Daily routine (5 minutes)

1. Check notifications / `replies.md` and answer anything in `notify` or `draft` mode.
2. `npm run status -- <campaign>`: look at acceptance rate, `failed` and `skipped` counts.
3. If a profile paused on a security screen, open it in MoreLogin and clear it yourself, then the next pass resumes.
4. Weekly: withdraw old pending invites in LinkedIn (My Network → Manage → Sent) to keep the pending count low.

## 8. Troubleshooting

| Symptom | Fix |
|---|---|
| `MoreLogin is not reachable` / 401 | Open MoreLogin and log in. |
| `test` FAIL "did not load the signed-in navigation" | Open that profile in MoreLogin and sign in to LinkedIn by hand. |
| Leads `skipped` with `missing {x}` | The CSV column is empty for them: add a fallback `{x|...}` or fill the data, then reset them in `data/outreach.db`. |
| `no Connect button on the profile` | They only allow Follow, or they're out of network. Expected for a few %. |
| `LinkedIn asks for their email to connect` | Their privacy setting needs an email. Skipped. |
| Nothing sends | Outside send hours / weekend in the leads' timezones, or the daily limit is hit (`status`). |
| LinkedIn changed its layout | Selectors live in `src/linkedin.js`. Run `test` to see what fails. |
