# morelogin-outreach

A LinkedIn automation agent for your team, run from Claude Code. It sends **connection** or **Sales Navigator
InMail** campaigns from your MoreLogin profiles in the background (headless, nothing on screen), at human pace and
inside each account's limits. It rotates InMails across every Sales Nav contract on a seat, reads replies and
answers or drafts them from your Conversation Flow, and keeps a **Campaign** sheet and a **Tracking** sheet in
Google Sheets.

```bash
git clone https://github.com/fredstar562/morelogin-outreach && cd morelogin-outreach && ./setup.sh
claude          # then type /outreach
```

`/outreach` sets up a campaign. The agent asks for your playbook doc, the campaign type, which MoreLogin group
sends, your lead lists, segments, messages and how to handle replies. It then creates the sheets, tests and
launches. `/outreach-status` and `/outreach-replies` check in later.

- **Cost:** sending is plain code (free). Only replies use AI: about 1 to 3 cents each with an Anthropic API key,
  so about $1 to $3 per account per month. `npm run cost` shows the real number.
- **Limits:** each profile has a stage (warmup / monitoring / active / paused) from its MoreLogin note or the
  Accounts tab, with daily and weekly caps, daily wobble, quiet days, and pauses on any LinkedIn warning.
- **InMail credits:** step 1 is an InMail (A/B versions), optionally with a connection request. Follow-ups only go
  when free (Open Profile, accepted connection) unless a step allows spending a credit.
- **Safety:** it never logs in, never clicks through a checkpoint, and never messages anyone outside an imported
  campaign.

Full guide: [SOP.md](SOP.md). Agent instructions: [CLAUDE.md](CLAUDE.md). Examples: `campaigns/example` (connections),
`campaigns/example-inmail` (InMails).

Code:
- `src/morelogin.js`: Local API.
- `src/browser.js`: CDP attach, human typing, security stop.
- `src/linkedin.js`: profile, invite, message, inbox, feed.
- `src/salesnav.js`: contracts, credits, lead page, InMail composer, Sales Nav inbox.
- `src/limits.js`: stages and caps.
- `src/engine.js`: one pass per profile.
- `src/writer.js` + `src/ai.js`: replies via the Anthropic API, with cost logging.
- `src/sheets.js` + `src/sync.js`: Google Sheets and CSV.
- `src/cli.js`: commands.
