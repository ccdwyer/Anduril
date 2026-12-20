const dismissed = new Set<string>();
const dismissalKey = (entry: string) => `t3code:dismissed-web-build:${entry}`;

export function dismissWebBuild(entry: string) {
  dismissed.add(entry);
  try {
    sessionStorage.setItem(dismissalKey(entry), "1");
  } catch {
    // The in-memory dismissal still survives reconnects when storage is blocked.
  }
}

export async function checkWebBuild(
  input: {
    origin: string;
    primaryUrl: string;
    serverVersion: string | undefined;
    development: boolean;
    desktop: boolean;
    hosted: boolean;
    current: string | null;
    signal: AbortSignal;
  },
  request = fetch,
): Promise<string | null> {
  if (
    input.development ||
    input.desktop ||
    input.hosted ||
    !input.serverVersion?.trim() ||
    !input.current ||
    URL.parse(input.primaryUrl)?.origin !== input.origin
  )
    return null;

  // Two deployments can share the same package version. Vite hashes the entry by content.
  const response = await request("/index.html", {
    cache: "no-store",
    mode: "same-origin",
    redirect: "error",
    signal: input.signal,
  });
  if (!response.ok) return null;
  const entry = /<script\b[^>]*\ssrc="(\/assets\/index-[\w-]+\.js)"/.exec(
    await response.text(),
  )?.[1];
  if (!entry || entry === input.current || dismissed.has(entry)) return null;
  try {
    if (sessionStorage.getItem(dismissalKey(entry))) return null;
  } catch {
    // Storage is optional.
  }
  return entry;
}
