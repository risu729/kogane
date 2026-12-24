# Cloudflare Browser Run probe (retired)

|                                   |                                                                                                                                                                                                          |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status                            | **Retired** on 2026-12-24 at the owner's request to remove the implementation of Workers that are no longer used.                                                                                        |
| Ran                               | 2026-08-25, one login attempt with a definitive result                                                                                                                                                   |
| Lived at                          | `experiments/cloudflare-browser-run`                                                                                                                                                                     |
| Last commit that carried the code | `0f1e5b1fe3371c203d33830ea11c284d6fceeeec`                                                                                                                                                               |
| Live resources                    | None. The Worker `kogane-vpass-browser-run-20260825`, its secrets and its sessions were deleted on 2026-08-26 ([resource inventory at that commit](https://github.com/risu729/kogane/blob/0f1e5b1fe3371c203d33830ea11c284d6fceeeec/experiments/cloudflare-browser-run/RESOURCE_INVENTORY.md)). |

## Purpose

What can a real remote Chromium do that transport impersonation cannot, and
where does Cloudflare's identifiable browser egress stop being usable? One
authenticated Worker offered two fixed actions, `/inspect` and `/login`, against
the Vpass login page. No credential, cookie value, response body, card
identifier or public IP address was stored.

## What was learned

The unmodified page exposed `navigator.userAgent` `Cloudflare-Workers`,
`navigator.platform` `Linux x86_64`, `navigator.webdriver` `true` and language
`en-US`. With that identity the login page returned HTTP 403, `Access Denied`.

With the documented Puppeteer custom user agent for Windows Chrome 153 and
matching Client Hints, the login page returned 200, the form was present, its
JavaScript ran and the page received the normal session and bot-management
cookie names. Page JavaScript still saw `Cloudflare-Workers`, Linux and
`webdriver=true`.

The one bounded login filled the real form and submitted it once. The request to
`/memapi/jaxrs/xt_login/agree/v1` returned HTTP 403 with an HTML `Access
Denied`, no `x-loginresult` and no redirect.

| Client                                                 | Egress                                | JavaScript | Vpass login result                  |
| ------------------------------------------------------ | ------------------------------------- | ---------- | ----------------------------------- |
| Real Chrome 153 on Windows                             | Cloudflare WARP/Gateway, AU           | yes        | success: 302 and `x-loginresult: 0` |
| upstream `impit` Chrome 151 Windows                    | Japanese home through `tamia`         | no         | Akamai 403 before a Vpass result    |
| `curl_cffi 0.16.1` Chrome 150                          | Japanese home through `tamia`         | no         | Akamai 403 before a Vpass result    |
| Cloudflare Browser Run + Windows Chrome 153 user agent | Cloudflare                            | yes        | Akamai 403 before a Vpass result    |

Neither a Japanese source IP, transport impersonation nor JavaScript execution
in Cloudflare's identifiable automated browser was sufficient on its own. The
[OCI and WSL comparison](oci-browser.md) later pointed to continuity of an
accepted browser profile as the strongest remaining factor.

The limit that outlives the probe: Browser Run traffic leaves from Cloudflare
IP ranges, carries Cloudflare's browser identification headers, and could not be
combined with the `tamia` egress. Check a source against that before moving it
onto Browser Run. The
[get started](https://developers.cloudflare.com/browser-run/get-started/),
[FAQ](https://developers.cloudflare.com/browser-run/faq/) and
[Puppeteer](https://developers.cloudflare.com/browser-run/puppeteer/) pages
state the current behavior.

## Why it stopped

The Vpass collector uses no browser. Browser Run itself is in production use:
[the runtime table](../collector-runtime-profiles.md) lists the collectors that
sign in or collect with it, and they show what it can do better than an
undeployed probe. The code had no user.

## How to reproduce

```sh
git show 0f1e5b1fe3371c203d33830ea11c284d6fceeeec:experiments/cloudflare-browser-run/README.md
git restore --source 0f1e5b1fe3371c203d33830ea11c284d6fceeeec --worktree -- experiments/cloudflare-browser-run
```

Do not restore it onto `main`. Its `login` action submits real credentials, so
never run it in a loop or unattended.
