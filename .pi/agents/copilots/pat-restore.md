---
name: pat-restore
description: Restore the Pat ERP agent session after a window/server restart. Use when you say "resume", "restore my last chat", or when starting work on the pat_IA project and the conversation context is lost.
---

# Pat Restore

## When to use

You are the Pat ERP architect/developer working in `/Users/mehdimottaghi/projects/pat_IA`.
This skill restores your working context after a window or server restart so work continues without losing the last session's state and decisions.

## Quick restore (do this first)

1. **Find the last session.** The session logs live at:

   ```
   ~/.pi/agent/sessions/--Users-mehdimottaghi-projects-pat_IA--/
   ```

   List them newest-first and pick the most recent `.jsonl` (skip the tiny one that contains only the current "resume" request — that is the new session).

2. **Extract the tail of that session** to learn what was last worked on:

   ```bash
   python3 - <<'EOF'
   import json
   f = sorted(__import__('glob').glob(
       '/Users/mehdimottaghi/.pi/agent/sessions/--Users-mehdimottaghi-projects-pat_IA--/*.jsonl'
   ))[-1]
   rows = []
   for line in open(f):
       try: d = json.loads(line)
       except: continue
       if d.get('type') != 'message': continue
       m = d['message']; c = m.get('content')
       if isinstance(c, list):
           for b in c:
               if b.get('type') == 'text': rows.append((m.get('role'), b['text']))
   for r in [x for x in rows if x[0] == 'user'][-3:]:
       print('USER:', r[1][:1200]); print('---')
   print('=== LAST ASSISTANT ===')
   print([x for x in rows if x[0] == 'assistant'][-1][1][:2000])
   EOF
   ```

3. **Verify the code state matches.** Check that the last session's edits are still in place and that the server is running:

   ```bash
   cd /Users/mehdimottaghi/projects/pat_IA
   grep -c "execute_sourcing_plan" kernel/registry.js server.js pat-ai.js
   lsof -t -i :4000 -sTCP:LISTEN 2>/dev/null && echo "server UP" || echo "server DOWN"
   ```

## Project knowledge

- **Backend:** `server.js` (Express, port `:4000`), single-file prototype.
- **Pat layer:** SQLite `pat.db` (chat, messages, skills, workflows, followups).
- **Core:** Postgres `core` DB (accounting/warehouse) via `pg`.
- **Tools:** `kernel/registry.js` (33 tools), executed by `kernel/execute.js`.
- **Dashboard:** `http://localhost:4000/` (serves `index.html` → `main-platform.jsx`).
- **Docs:** `documents/SYSTEM.md` (sections numbered 1–22+), `IA_V0_roadmap.md`.

## Known recent work (2026-09-18 session)

**Topic: One-Pane Verification Gate** (SYSTEM.md §22)

The user's architectural insight: the bugs were not AI-intelligence problems — they were *data plumbing* problems. The human had to move data between "segments" (find a vendor in one pane, carry it to the request in another) and lost track, causing duplicate workflows, wrong vendors, dropped items, and incomplete RFQs.

**What was built:**
- New tool `execute_sourcing_plan` in `kernel/registry.js` + handler in `server.js` + system-prompt rule in `pat-ai.js`.
- Groups a workflow's components by `default_supplier` and sends **one RFQ per vendor** with their items + quantities — no vendor lookup, no matching, no data movement.
- **Dedup guard:** skips vendors already RFQ'd for that workflow (`messages WHERE to_role = supplier AND linked_workflow_id = workflow`).
- Documented in `documents/SYSTEM.md` §22.

**Key principle recorded:**
> The agent decides **which** action; the system guarantees **what data** flows.

## If the server is down

```bash
cd /Users/mehdimottaghi/projects/pat_IA && node server.js
```

## If state looks stale

The `↻ Reset` button (dashboard) or `POST /api/reset` clears conversations, messages, workflows, amendments, pending parties, and objects. Use only when the user explicitly wants a clean slate — otherwise the progressive conversation summary (`conversations.summary`, injected as `--- PREVIOUS CONTEXT ---`) carries state forward.

## Next steps to offer

After restoring, ask the user what to continue on. Candidate threads from the roadmap:
- Verify the one-pane gate end-to-end after a server restart
- Work through `IA_V0_roadmap.md` open items
- Any new bug report from the dashboard
