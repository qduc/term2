# Web client LAN/TLS threat model

The `dev` and `start` scripts in `web-client/package.json` pass `-H` from
`chooseListenHost` in `web-client/lib/server/listen-host.js`. It reads the
comma-separated `TERM2_WEB_CLIENT_ALLOWED_HOSTS` value: when it is unset or
empty, or when it contains no accepted entry—including `0.0.0.0`, `::`, `*`,
or any other rejected entry—the listen address remains `127.0.0.1`; otherwise,
the first accepted host is the listen address. The
`assertLocalStateChangingRequest` guard in
`web-client/lib/server/request-guards.ts` allows loopback plus every accepted
host in that list for `Host` and `Origin`; it does not allow every host.

The gateway is reached through its Unix socket. Binding the web client on a LAN
address does not publish the gateway. A LAN listener exposes the signed-in
user's sessions and local-owner settings; it does not expose the gateway socket
or provider keys in the projection.

Those scripts require operator-managed TLS. The packaged `term2-web --lan`
instead terminates HTTPS and checks browser pairing in `scripts/web-lan.mjs`
before streaming to a loopback-only Next listener. The launcher binds a separate
loopback socket for administration; the LAN socket never grants device admin
access, even with `--no-auth`. `--no-tls` explicitly opts into plaintext HTTP
with a separate cookie name and trust store. See the
[launcher instructions](../../../website/src/content/docs/remote/web-gateway.md#pair-your-own-devices-on-a-trusted-lan)
for trust, revocation and the explicit `--no-auth` exception.
