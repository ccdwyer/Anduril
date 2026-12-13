# Factory live viewing relay

Run `node scripts/factory/lv/relay/receiver.mjs` from a dependency-installed checkout on the relay host. Supply the same `T3CODE_FACTORY_LIVE_VIEWING_RELAY_ID` and high-entropy `T3CODE_FACTORY_LIVE_VIEWING_RELAY_SECRET` to the receiver and Factory server through your secret manager. Keep both clocks synchronized within 30 seconds.

The receiver binds to `127.0.0.1:8787`. Override the port with `T3CODE_FACTORY_LIVE_VIEWING_RELAY_PORT`. Put an HTTPS reverse proxy on that host in front of `POST /relay/forward`, limit request bodies to 16 MiB including base64 and metadata, disable caching and body logging, and configure the Factory server's `T3CODE_FACTORY_LIVE_VIEWING_RELAY_URL` with the full HTTPS URL. Restart both processes after rotating the shared secret.

The receiver verifies the request HMAC, relay identity, freshness, nonce and image digest, then returns the image and a signed acknowledgement bound to the request. The Factory server checks the returned bytes and signature before making the frame available to viewers. The receiver keeps a bounded nonce history in memory. Use one receiver process per relay ID because the replay history is local to that process. Acknowledgement shows a relay round trip and does not establish that a viewer displayed the frame.
