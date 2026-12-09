# Security Policy

## Supported Versions

| Version | Supported          |
| ------- | ------------------ |
| 1.x     | :white_check_mark: |
| < 1.0   | :x:                |

Only the latest 1.x release receives security fixes.

## Reporting a Vulnerability

**Do not open a public issue for security vulnerabilities.**

Report privately through
[GitHub Security Advisories](https://github.com/Taiizor/fab-claim-free/security/advisories/new)
(private by default).

Include:

- A description of the vulnerability and where it is (`fab-claim-free.js`, the tests, or
  the GitHub workflows)
- Steps to reproduce or a proof of concept
- The potential impact

Never include real cookies, CSRF tokens or other account data in a report; made-up values
are enough to show the problem.

You can expect an initial response within 7 days. Once a fix is available, we will publish
a GitHub Security Advisory and credit the reporter (unless anonymity is requested).

## What the Script Can Do

`fab-claim-free.js` runs inside the www.fab.com page, **with your logged-in Fab session**.
Anything pasted into that console can act as you on Fab. The script itself:

- sends requests only to Fab's own same-origin `/i/...` endpoints, with
  `credentials: "same-origin"`;
- reads the CSRF token from the `fab_csrftoken` cookie (or the page's
  `csrfmiddlewaretoken` field) and sends it only in the `X-CsrfToken` header of those
  requests;
- reads your profile (`/i/users/me`) and may switch your "Show products in My Library"
  preference off during a scan, restoring it afterwards (if the tab is closed or reloaded
  mid-run, only a best-effort restore request can be sent as the page goes away);
- adds listings it has verified as free (price 0) and not yet owned to your library;
- sends nothing to any other host, stores nothing outside the page, and logs no cookies or
  tokens.

## In Scope

- Code in `fab-claim-free.js` that sends data to any host other than www.fab.com, exposes
  or logs cookies or the CSRF token, or can be made to run code from page content.
- Claiming anything that is not a verified free listing, or anything the user did not ask
  for.
- Leaving the "Show products in My Library" preference changed after a run ends, is
  stopped, or fails.
- A weakened stop on HTTP 429 / 403 or Fab's verification challenge.
- Weaknesses in this repository's GitHub workflows (for example script injection or an
  over-privileged token).

## Staying Safe as a User

- **Only copy the script from this repository**
  (`https://github.com/Taiizor/fab-claim-free`), ideally from a tagged release. A tampered
  copy from a forum, video description, gist or chat message can do anything your Fab
  session can do.
- **Review the code before you paste it.** It is one readable, unminified file with no
  dependencies and loads no code from elsewhere. Browsers show a warning before your first
  paste into the console; that warning exists for exactly this reason.
- **Never share console output, Network tab entries, HAR files or screenshots that contain
  cookies or tokens.** The summary object (`window.__fabClaimSummary`) holds no cookies or
  tokens, but it does list listing titles from your run. Nobody working on this project will
  ever ask for your cookies, tokens or password.
- Fab may rate-limit or challenge automated use. The script stops on HTTP 429 / 403; wait,
  complete any verification in the normal Fab UI, and keep the default delays. Automated
  use of your account is at your own risk under Fab's terms.

## Out of Scope

- Fab's own services, website and APIs. This project is unofficial and not affiliated with
  Epic Games or Fab; report issues in Fab itself to Epic Games through its own channels.
- Rate limits, verification challenges or account actions taken by Fab.
- Modified copies of the script, other browser extensions or software already running on
  your machine, and social-engineering attempts to make you paste something.
