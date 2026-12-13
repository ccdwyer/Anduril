// Only the paired tab knows which environment initiated this sign-in.
const reply = new URLSearchParams(location.search);
history.replaceState(null, "", location.pathname);
const state = reply.get("state");
if (state && state.length <= 1024 && reply.getAll("state").length === 1) {
  const channel = new BroadcastChannel("factory-oidc-" + state);
  const code = reply.getAll("code").length === 1 && !reply.has("error") ? reply.get("code") : null;
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- BroadcastChannel is origin scoped and has no targetOrigin parameter.
  channel.postMessage({ state, code });
  channel.close();
  window.close();
}
