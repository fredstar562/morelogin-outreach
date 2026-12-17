# morelogin-outreach

LinkedIn outreach across MoreLogin profiles. You give it lead lists, and it segments them and runs a
connect + message sequence per segment. It notifies you on every reply and, per segment, can draft or send the
answer too.

- **Start here:** open the folder in Claude Code and run `/outreach`. The agent asks for your lead lists, splits
  them into segments, writes the sequence, asks how replies should be handled (notify me / draft / auto), tests,
  then launches.
- **Full SOP:** [SOP.md](SOP.md), covering setup, the MoreLogin Local API, campaign format, running, replies,
  safety limits, the daily routine and troubleshooting.

```bash
npm install
npm run profiles                       # MoreLogin profiles you can send from
npm run import -- example              # load campaigns/example/*.csv
npm run plan -- example                # preview the messages
npm run test:live -- example           # live read-only checks + a test notification
npm run run -- example --dry        # full pass, nothing sent
nohup npm start -- example >> log/daemon.out 2>&1 &
npm run status -- example
```

Code: `src/morelogin.js` (Local API), `src/browser.js` (CDP attach, minimised window, human typing, security stop),
`src/linkedin.js` (profile, invite, message, inbox), `src/engine.js` (one pass per sender),
`src/campaign.js` (CSV, segments, templates), `src/notify.js`, `src/writer.js` (reply drafts via `claude -p`),
`src/cli.js`.
