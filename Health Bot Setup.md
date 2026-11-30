# Clarke Mechanical Bot — Nightly Maintenance Check

The bot checks the whole app **every night at 11:00 PM Eastern**. While it runs, the app shows a "System under maintenance" screen. It alerts you whenever it finds a problem.

## The maintenance screen

- **Who sees it:** everyone, including the login page and customers, for as long as the check runs. That is usually 15 to 30 minutes.
- **What it says:** when maintenance started, about when the system will be back, and that nothing saved is lost. It clears by itself.
- **Admins:** see the screen with a **Continue anyway** button.
- **Staff you allow:** on the **Clarke Mechanical Bot** page, under "Who can keep working during maintenance", switch on any technician or office person. They skip the screen. It takes effect in about 20 seconds, even if maintenance is already running, and stays on until you switch it off.
- **Nothing is lost:** the server keeps accepting work the whole time. Photos and job updates saved on a phone still upload, and incoming calls, texts and payment confirmations are still recorded. Customers can't start a new payment or booking on the website until the screen clears.
- **It can't get stuck:** the screen switches itself off 60 minutes after it starts, no matter what. An admin can also tap **End maintenance now** on the bot page.
- **Old iPhone app:** phones that haven't installed the latest build don't show the screen and keep working as normal.

## What the bot does each night

**In a real Chrome browser (GitHub Actions)**

1. Confirms the maintenance screen is showing to visitors, and that an allowed login can still work.
2. Opens the live website as each role: customer, technician, leads agent, office manager and admin.
3. Goes through about 67 screens at all five sizes (phone 320, 375, 390, 430 and desktop). On each one it pauses, then scrolls from top to bottom before judging it.
4. Flags any of these:
   - crashes, blank screens or "This screen hit a snag";
   - server errors or unexpected sign-outs;
   - pages that scroll sideways on a phone;
   - buttons that are cut off, covered or too small;
   - pages with no Back button, or a Back button that does nothing;
   - a screen that should list the bot's test customer, job, invoice or estimate but doesn't.
5. Taps the safe buttons on every page and flags any that do nothing.
6. Runs the key flows:
   - invoice → View → Download PDF is visible on screen;
   - Pay shows only on an invoice that's actually payable, and drafts stay hidden;
   - an estimate shows Accept/Decline;
   - Request Service → Send Request is visible on screen;
   - the technician's job opens with its buttons;
   - a photo taken with no signal is kept and uploads when signal returns.

**On the server (Render)**

1. Runs a 22-step job walkthrough through the real app, with a pause after every step:
   - the office books a job, and the technician sees and opens it;
   - the technician starts it and is clocked in automatically;
   - the office and the customer's portal both show it as in progress;
   - a job note is saved, and a part is added and removed;
   - the finished-work photo is saved and intact;
   - the work is marked done, and the clock keeps running until the job is closed;
   - the office closes the job, the technician is clocked out automatically, and the hours and proof photo are right;
   - no invoice is created, and the customer sees the finished job with its sign-off.
2. Opens every portal's data as each role, and checks each role is blocked from pages it shouldn't reach.
3. Runs the security / hacker scan over the last 24 hours:
   - protected areas refuse logged-out visitors;
   - fake, expired and tampered logins are rejected;
   - failed sign-ins, lockouts and wrong 2-step codes;
   - hacker probes, request bursts and server crashes;
   - new admin or office accounts, or role changes.
4. Housekeeping: removes empty "Phone caller" records (kept in a recycle bin for 30 days).
5. Cleans up everything it made and proves nothing was left behind.
6. Closes the maintenance window.

**Safety:** The bot uses its own test customer, jobs and logins. Your staff never see them. They never email, text or push anyone, and they never create invoices or points or touch inventory. The bot can't see or change any real customer, job, invoice, employee or message. Its logins stop working the moment it cleans up.

## Alerts

- If anything fails, every admin gets an **in-app alert and an email** with the full log attached. You'll get it after each nightly check until the problem is fixed.
- If the whole app is down, **GitHub emails you** that the "Clarke Mechanical Bot" workflow failed.
- A problem that starts in the morning isn't reported until that night. Tap **Run sweep now** on the bot page any time for a quick server-side check with no maintenance screen.
- **Log files:** the last four months of runs can be downloaded from the bot page.

## Setup

The one-time setup is unchanged: Render and GitHub both need the same `CRON_KEY`. If the bot was already running every 2 hours, there is nothing new to set up. Just deploy:

```
~/Desktop/"Clarke Mechanical"/deploy.sh "Nightly 11 PM maintenance check"
```

## Trying it before tonight

1. Go to GitHub → repo → **Actions** → **Clarke Mechanical Bot** → **Run workflow**.
2. Leave "Show the maintenance screen" **off** for a quiet test run. Tick it to see the real thing, maintenance screen included.

Don't run it with the maintenance screen within 6 hours before 11 PM. The server allows only one maintenance window per night, so the scheduled run would be skipped.

## Good to know

- **11 PM and daylight saving:** GitHub's clock doesn't follow daylight saving, so the job is scheduled twice (10 PM and 11 PM in winter, 11 PM and midnight in summer). Only the 11 PM one runs.
- **Start time isn't exact:** GitHub often starts scheduled jobs 5 to 20 minutes late. The maintenance screen appears when the check actually starts, not at 11:00 sharp.
- **GitHub minutes:** one run a night is roughly 30 minutes, about 900 minutes a month. That is well inside the 2,000 free minutes for a private repo.
- **Backup:** if GitHub misses a night, the server runs its own sweep between 1 and 5 AM Eastern if it happens to be awake. That backup has no browser checks and no maintenance screen.
- **If `git push` is refused** with a message about "workflow scope", run `gh auth refresh -s workflow`, or push once from GitHub Desktop.
