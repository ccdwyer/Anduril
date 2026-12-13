import { useEffect, useState } from "react";
import type { ScreenshotArtifactBinding } from "./AnnotateScreenshotModal";

type LoadedImage = { src: string; width: number; height: number };

export const isProofImage = (mimeType: string) =>
  /^image\/(png|jpeg|webp)$/i.test(mimeType.split(";", 1)[0]?.trim() ?? "");

async function readScreenshot(
  binding: Pick<ScreenshotArtifactBinding, "artifactId" | "imageUrl" | "artifactSha256">,
  signal: AbortSignal,
  attempt: number,
) {
  const expected = `/api/factory/evidence/${encodeURIComponent(binding.artifactId)}/content`;
  if (binding.imageUrl !== expected || [".", ".."].includes(binding.artifactId)) return null;
  const response = await fetch(expected, {
    signal,
    mode: "same-origin",
    redirect: "error",
    cache: attempt === 0 ? "no-store" : "reload",
    referrerPolicy: "no-referrer",
  });
  if (!response.ok) return null;
  const blob = await response.blob();
  if (!isProofImage(blob.type)) return null;
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
  return hex === binding.artifactSha256.toLowerCase() ? blob : null;
}

export function useScreenshotImage(binding: ScreenshotArtifactBinding) {
  const [image, setImage] = useState<LoadedImage | "failed" | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { artifactId, imageUrl, artifactSha256 } = binding;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancel outstanding media reads and revoke the private blob on close or retry
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let url: string | undefined;
    const load = async () => {
      const blob = await readScreenshot({ artifactId, imageUrl, artifactSha256 }, signal, attempt);
      if (signal.aborted) return;
      if (!blob) {
        setImage("failed");
        return;
      }
      url = URL.createObjectURL(blob);
      const decoded = new Image();
      decoded.src = url;
      await decoded.decode();
      if (!signal.aborted)
        setImage({ src: url, width: decoded.naturalWidth, height: decoded.naturalHeight });
    };
    void load().catch(() => {
      if (!signal.aborted) setImage("failed");
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [artifactId, imageUrl, artifactSha256, attempt]);
  return {
    image,
    retry: () => {
      setImage(null);
      setAttempt((n) => n + 1);
    },
  };
}
