# TAMIA raw TCP bridge (retired)

|                                   |                                                                                                                                                                                                   |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status                            | **Retired** on 2026-12-24. The mechanism worked, and no collector needs it.                                                                                                                       |
| Ran                               | 2026-08-25, two login attempts in total                                                                                                                                                           |
| Lived at                          | `experiments/tamia-tcp-bridge`                                                                                                                                                                    |
| Last commit that carried the code | `0f1e5b1fe3371c203d33830ea11c284d6fceeeec`                                                                                                                                                        |
| Live resources                    | None. The Worker `kogane-tamia-tcp-bridge-20260825` and its `BRIDGE_TOKEN` were deleted on 2026-08-26 ([resource inventory at that commit](https://github.com/risu729/kogane/blob/0f1e5b1fe3371c203d33830ea11c284d6fceeeec/experiments/tamia-tcp-bridge/RESOURCE_INVENTORY.md)). |

## Purpose

When a collector needs the Japanese home egress and its own TLS and HTTP/2
fingerprint, does an authenticated WebSocket to `TAMIA.connect()` give it both
without becoming a general proxy? A local adapter accepted HTTP CONNECT on the
loopback address and carried the bytes to a Worker, which opened a raw socket to
one of four fixed destinations. The inner TLS session stayed between the client
and the destination.

## What was learned

**The bridge works.** Cloudflare trace and an independent IP echo returned the
same stable IP hash with `loc=JP`, `warp=off` and `gateway=off`. For both
`curl_cffi` profiles the normalized JA4 and the Akamai HTTP/2 hash were
identical with and without the bridge.

| Client profile                 | Platform represented | JA4                                    | Akamai HTTP/2 hash                 | Vpass pages before login             |
| ------------------------------ | -------------------- | -------------------------------------- | ---------------------------------- | ------------------------------------ |
| `curl_cffi 0.16.1` `chrome116` | Windows 10           | `t13d1516h2_8daaf6152771_f37e75b10bcc` | `a345a694846ad9f6c97bcc3c75adbe26` | 200, direct and through the bridge   |
| `curl_cffi 0.16.1` `chrome150` | macOS Tahoe          | `t13d1516h2_8daaf6152771_806a8c22fdea` | `52d84b11737d980aef856699f885ca86` | 200, direct and through the bridge   |
| upstream `impit` `chrome151`   | Windows, Chrome 151  | `t13d1516h2_8daaf6152771_806a8c22fdea` | `72bcd337b9239714736fe0ad43766ce7` | 200 through the bridge               |

**It was not enough for Vpass.** One login with `impit` Chrome 151 and, later,
one with `curl_cffi` Chrome 150 went through the verified Japanese route. Both
got HTTP 403 with HTML from Akamai, no `x-loginresult` and no redirect. Home
egress and a current Chrome-like transport do not pass Akamai's browser checks.
Which signal decided was not isolated. Do not add repeated password attempts to
such a profile.

## Why it stopped

Its first stop condition was that the collectors settle on binding the Tunnel
directly, so that none can need a separate bridge. GLOBAL PASS, SBI Shinsei,
St.George and SMBC Direct declare `vpc_networks` with the `tunnel_id` in their
own Workers. The open item about a bridge in
[authenticated collectors](../authenticated-collectors.md) belongs to a Vpass
design that was replaced by the Android JSON protocol.

## How to reproduce

```sh
git show 0f1e5b1fe3371c203d33830ea11c284d6fceeeec:experiments/tamia-tcp-bridge/README.md
git restore --source 0f1e5b1fe3371c203d33830ea11c284d6fceeeec --worktree -- experiments/tamia-tcp-bridge
```

If a collector ever routes through it, build it as a service with these limits:
the client cannot choose a destination or port, a random token exists only while
the adapter runs, sizes and connection time are bounded, and the Worker never
ends the inner TLS session or stores traffic. The `tamia` Tunnel is shared
infrastructure: never delete it as cleanup.
