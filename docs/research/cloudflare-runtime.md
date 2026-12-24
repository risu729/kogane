# Cloudflare runtime and egress probe (retired)

|                                   |                                                                                                                                                                                                                                                             |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status                            | **Retired** on 2026-12-24. Its stop condition was met: collectors run in Cloudflare Containers in production.                                                                                                                                               |
| Ran                               | 2026-08-25                                                                                                                                                                                                                                                  |
| Lived at                          | `experiments/cloudflare-runtime-probe`                                                                                                                                                                                                                      |
| Last commit that carried the code | `0f1e5b1fe3371c203d33830ea11c284d6fceeeec`                                                                                                                                                                                                                  |
| Live resources                    | None. The Worker `kogane-vpass-runtime-probe-20260825` and its Durable Object namespace were deleted on 2026-08-26; no Container application or registry image ever existed ([resource inventory at that commit](https://github.com/risu729/kogane/blob/0f1e5b1fe3371c203d33830ea11c284d6fceeeec/experiments/cloudflare-runtime-probe/RESOURCE_INVENTORY.md)). |

## Purpose

Which network identity does each Cloudflare runtime path present, and can a
Container reach a Japanese egress at all? One Worker compared plain `fetch`,
Container native `fetch`, Container `impit`, `fetch` through the `tamia` Tunnel
and raw `connect()` through it. Its public endpoints returned a SHA-256 of the
observed IP, never the address.

## What was learned

All successful probes used the same fixed Chrome 142 user agent.

| Path                                    | Runs | HTTP     | Stable JA4                             | HTTP/2 Akamai hash                 | IP hash                 |
| --------------------------------------- | ---: | -------- | -------------------------------------- | ---------------------------------- | ----------------------- |
| Worker `fetch()`                        |    3 | h2       | `t13d1312h2_a44d0ee8b3cc_485d6013ba69` | `175a6d4585f5a5c52b0f6fcca2977cd0` | changed on each request |
| `TAMIA.fetch()`                         |    3 | HTTP/1.1 | `t13d1510_8daaf6152771_78e6aca7449b`   | none                               | changed on each request |
| `TAMIA.connect()` to `api.ipify.org:80` |    3 | raw TCP  | not applicable                         | not applicable                     | stable across all runs  |
| local Docker native `fetch()`           |    1 | HTTP/1.1 | `t13d1714h1_5b57614c22b0_6a3d802a7139` | none                               | not compared            |
| local Docker `impit`                    |    1 | h2       | `t13d1516h2_8daaf6152771_d8a2da3f94cd` | `948837f50c4abc75e8d2cca62287ad4d` | not compared            |

- A fixed user agent did not make any of the TLS and HTTP stacks equivalent.
- `fetch()` through a VPC binding originates HTTP and TLS again, so it is no
  transparent transport for a client's fingerprint. Raw `connect()` selects the
  Tunnel without imposing one and gave a stable egress IP.
- Moving only the source IP to `tamia` did not reproduce a real Chrome client.
  With the same egress IP as a successful Chrome 153 login, `impit` with its
  `chrome142` profile got HTTP 403 from Akamai, once from WSL and once from the
  Container image in local Docker. Neither attempt was retried.
- Cloudflare rejected the Container image upload, because the account was then
  on the Workers Free plan.

The directory also held a design for a serverless Vpass collector: headed Chrome
in a Container that imports a session from an accepted browser. The deployed
collector uses the Android JSON protocol and no browser, so the design was never
built. Two of its rules still hold for any Container collector: its disk does
not survive a sleep, and a restarted instance can run in another location.

## Why it stopped

Its second stop condition was that Containers are available on the account's
plan and a real collector uses them. GLOBAL PASS, SBI Shinsei and St.George do
([runtime table](../collector-runtime-profiles.md)). They bind the Tunnel by
`tunnel_id` and relay through raw `connect()`, as this probe suggested.

## How to reproduce

```sh
git show 0f1e5b1fe3371c203d33830ea11c284d6fceeeec:experiments/cloudflare-runtime-probe/README.md
git show 0f1e5b1fe3371c203d33830ea11c284d6fceeeec:experiments/cloudflare-runtime-probe/SERVERLESS-VPASS-DESIGN.md
git restore --source 0f1e5b1fe3371c203d33830ea11c284d6fceeeec --worktree -- experiments/cloudflare-runtime-probe
```

Do not restore it onto `main`. A deployment creates a public probe endpoint that
must be deleted again. The `tamia` Tunnel is not part of the probe: never delete
it as cleanup.
