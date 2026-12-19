import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
} from "@t3tools/shared/hostClassification";

export function teamOrigin(address: string | undefined | null) {
  const url = address && URL.parse(address);
  if (
    !url ||
    url.username ||
    url.password ||
    isLocalLoopbackHost(url.hostname) ||
    isWildcardHost(url.hostname) ||
    /(?:^|\.)localhost\.?$/iu.test(url.hostname) ||
    (url.protocol !== "https:" && !(url.protocol === "http:" && isPrivateNetworkHost(url.hostname)))
  )
    return null;
  return url.origin;
}

export function teamLink(origin: string, credential: string, invitation: string) {
  const url = new URL("/pair", origin);
  url.hash = new URLSearchParams({
    "factory-connect": credential,
    "factory-invite": invitation,
  }).toString();
  return url.href;
}
