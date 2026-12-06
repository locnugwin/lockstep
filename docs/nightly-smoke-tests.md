# Nightly smoke tests

Every night a Grok Bot opens the production site in a real browser, clicks
through the main pages, and posts a pass/fail report. There is no test code in
this repo: the test is a routine saved on the Bot, and this page is its source
of truth.

## Where it lives

| | |
| --- | --- |
| Service | [Grok Bot](https://grok.com) on Anton's Grok account |
| Bot | Grok Clanker |
| Routine | Lockstep nightly smoke test |
| Schedule | Every night at 3:00 AM Central, give or take 15 minutes |
| Target | `https://165.232.130.148/` (production) |
| Report | Posted in the Grok Clanker chat |

The Bot runs on its own cloud computer, so the tests run whether or not
anyone's laptop is on.

## What it checks

All four checks are read-only. The Bot never uploads a video, submits a form,
or changes anything on the site.

| # | Step | Passes when |
| --- | --- | --- |
| 1 | Open `/` | The page title is "Lockstep", the tagline "Every step, together." is visible, and the "Assess My Performance" and "Let's Step Together" buttons are both visible |
| 2 | Click "Assess My Performance" | The URL ends in `/assess` and the "Video Assessment" heading is visible |
| 3 | Go back to `/`, click "Let's Step Together" | The URL ends in `/live` and the page renders content. The Bot declines the camera and microphone prompt |
| 4 | Open `/coach/profile` | The response is HTTP 200 with a JSON body |

Check 4 is the same endpoint `scripts/deploy-production.sh` uses for its health
check, so it confirms the Mastra server behind nginx is up. Checks 1 to 3
confirm the built frontend is being served and client-side routing works.

The Bot takes a screenshot at every check and retries a failing check once
after 30 seconds before calling it a failure.

## Signing in

Production sits behind a browser sign-in prompt. When the Bot reaches it, it
posts "Sign in to Lockstep in the browser prompt, then hand the screen back" in
the chat. Click **Take over**, type the production login into the prompt on the
Bot's screen, and click **I'm done**. The run continues from there. The login
is never typed into the chat.

## Reading the report

Each run posts one message in the Grok Clanker chat:

- A first line with `PASS` or `FAIL` and the date.
- A table with one row per check: the check, its result, and what the Bot saw.
- Screenshots for any check that failed.

A `FAIL` on check 4 alone means the frontend is up but the Mastra server is
not: start with `journalctl -u lockstep` on the server. A `FAIL` on check 1
means the site itself is unreachable or the build is broken.

## Running it on demand

Message the Bot:

> Run the Lockstep nightly smoke test once now and post the report here.

This is useful right after a deploy.

## Changing the tests

Edit the routine by telling the Bot what to change, in plain language, for
example:

> In the Lockstep nightly smoke test, add a check that `/lab` loads and shows
> its heading.

Then update the table above in the same change so this page keeps matching the
routine. To see the routine's current settings, open the Bot's details panel or
ask it "show me the settings of the Lockstep nightly smoke test".

## The routine's instructions

The routine was created from this prompt. Reuse it to recreate the routine on
another Bot or account.

```text
Create a routine called "Lockstep nightly smoke test" that runs every night at
3:00 AM and does these read-only checks in the browser on
https://165.232.130.148/ :

(1) Open / . Pass if the page title is "Lockstep", the tagline "Every step,
    together." is visible, and the buttons "Assess My Performance" and "Let's
    Step Together" are both visible.
(2) Click "Assess My Performance". Pass if the URL ends in /assess and the
    heading "Video Assessment" is visible.
(3) Go back to / and click "Let's Step Together". Pass if the URL ends in /live
    and the page renders content (not blank, no error screen). Decline any
    camera or microphone prompt.
(4) Open /coach/profile . Pass if it returns HTTP 200 with a JSON body.

Rules: do not upload anything, do not submit forms, do not change anything on
the site. Take a screenshot at each check. Retry a failing check once after 30
seconds. When the browser asks for the site login, hand me the screen so I can
type it; never ask for it in chat.

Report in this chat: one line with PASS or FAIL and the date, then a short
table of check, result and what you saw, with screenshots for any failure.
```
