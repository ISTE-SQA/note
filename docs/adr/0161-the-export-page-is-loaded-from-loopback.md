# 0161 — The export page is loaded from loopback

- **Status:** superseded by [0006](0006-background-work-is-keyed-jobs-and-an-export-is-a-mime-type.md), which absorbed it on 2026-09-26
- **Date:** 2026-09-15
- **Follows:** [ADR 0006](0006-background-jobs-and-the-render-service.md) — the render service loads the
  platform's own export page in a headless Chromium

## Context

The platform names the page a render loads as `PUBLIC_ORIGIN/export/:id?type=…&token=…`
(`packages/server/src/exports/service.ts`). That is the address a person's browser uses, and the render
pod is not a person's browser.

cluster6 is served as `https://note.cluster6.internal`: a name that exists only in hosts files, under a
CA of the instance's own (`constrained-ca.sh`). From inside the cluster both halves of that fail:

1. **The name.** CoreDNS has never heard of it, so the page never loads. `docs/STATUS.md` recorded this
   as "pods cannot resolve the name".
2. **The certificate.** Playwright's Chromium does not trust the instance's CA, so even with the name
   fixed the navigation fails with `net::ERR_CERT_AUTHORITY_INVALID`.

So every export on cluster6 failed before the page drew anything.

The page does not need the public address. It fetches `/api/...` relative to itself, opens its socket
from `window.location` (`packages/client/src/lib/connection.ts`), and its CSP is `'self'`. The server
checks no Origin or Host header: CORS only adds headers, and a render token never sets a cookie. What
the page needs is **one origin that answers the shell and the API together**. To a person, the gateway
is that origin.

## Options

1. **A publicly trusted certificate on a real hostname.** This is the right answer for people, and it
   fixes this too. It depends on DNS and a certificate authority outside this repository, and it leaves
   the renderer depending on the public path, so the next instance on a private CA breaks again.
2. **`hostAliases` on the render pod plus `ignoreHTTPSErrors`.** Two small changes. The second turns
   off the one check the private CA exists for, in the process that carries a live render token in the
   URL.
3. **Trust the instance CA in the render image.** The image would differ per instance. Playwright's
   Chromium was also observed ignoring locally added roots in a Linux container.
4. **An in-cluster Service that joins the shell and `/api`.** Nothing serves both on one internal
   address today, so it would be a new Deployment. It would also be plain HTTP on a non-loopback host,
   which is not a secure context, so browser APIs a plugin's projection uses could be withheld.
5. **A proxy on loopback inside the render service.** `/api` goes to `API_ORIGIN`, upgrades included;
   everything else goes to the shell's in-cluster Service. Chromium loads the page from
   `http://127.0.0.1:<port>`.

## Decision

**Option 5.**

- **The setting.** `RENDER_SHELL_ORIGIN` is a render-service setting, like `API_ORIGIN`, because the
  question is how this process reaches the platform. When it is set, `ShellProxy`
  (`packages/render-service/src/shell-proxy.ts`) listens on an ephemeral loopback port at startup, and
  `Renderer` replaces the job URL's origin with it. The path, the query and the token stay unchanged.
- **Unset changes nothing.** The job's own URL is loaded, which is right for a checkout, where
  `PUBLIC_ORIGIN` is `localhost`.
- **Loopback is a secure context to Chromium.** The page keeps every API it has behind a person's HTTPS
  gateway. Nothing outside the pod can reach the port.
- **`/api/internal` is refused, as the gateway refuses it.** The pod's address is on
  `RENDER_SERVICE_ALLOWED_IPS`, and the page runs plugin code. The shared secret still guards those
  routes, but a page has no business on that prefix. The check is made on the path as the platform
  will read it: dot segments resolved, percent-decoding applied and repeated slashes collapsed. So
  `/api/%69nternal` and `/api//internal` are refused too.
- **OpenTofu always sets it**, to `http://note-client.<namespace>.svc.cluster.local`. Staying inside
  the cluster is right on any instance, not only one on a private CA.

The server is unchanged, and so is the job's URL. An older renderer keeps working against a newer
server, and the reverse.

## Consequences

- **Exports on a private CA or a hosts-file name work** once the render image and the Deployment carry
  this. That means a release tag and an apply, because the renderer is an image.
- **The export page no longer passes through the gateway.** The gateway's body-size and timeout
  policies do not apply to it. The page only reads, and the result goes back over `API_ORIGIN` as it
  always has.
- **The render pod must be able to reach `note-client`.** No NetworkPolicy exists in `infra/tofu`
  today. If one is added, it must allow this.
- **The page's origin is no longer `PUBLIC_ORIGIN`.** Nothing reads that origin in the page. If a
  plugin's exportable projection ever builds an absolute link from `window.location`, it will point at
  loopback. None does today.
- **Rate limiting keys a render by the render pod's address** rather than a gateway-forwarded one. The
  proxy adds no `X-Forwarded-For`.
