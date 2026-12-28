import type { ContextMenuItem } from "@t3tools/contracts/ipc";
import * as Electron from "electron";
import { msg } from "gt-i18n";
import { m } from "../i18n/messages.ts";

export function makeDisplayMediaPicker(
  window: Electron.BrowserWindow,
  origin: string,
  choose: (items: readonly ContextMenuItem[]) => Promise<string | undefined>,
) {
  let pending = false;
  return async (
    request: Electron.DisplayMediaRequestHandlerHandlerRequest,
  ): Promise<Electron.Streams | null> => {
    const frame = request.frame;
    const isCurrent = () =>
      !window.isDestroyed() &&
      !window.webContents.isDestroyed() &&
      frame !== null &&
      !frame.detached &&
      frame === request.frame &&
      frame === window.webContents.mainFrame &&
      frame.origin === origin;
    if (
      pending ||
      !request.userGesture ||
      !request.videoRequested ||
      request.audioRequested ||
      (request.securityOrigin !== origin && request.securityOrigin !== origin + "/") ||
      !isCurrent()
    )
      return null;

    pending = true;
    try {
      const sources = await Electron.desktopCapturer.getSources({
        types: ["window", "screen"],
        thumbnailSize: { width: 0, height: 0 },
      });
      if (!sources.length || !isCurrent()) return null;
      const selected = await choose([
        { id: "prompt", label: m(msg`Share a window or display with Factory`), disabled: true },
        ...sources.map(({ id, name }) => ({
          id,
          label: id.startsWith("screen:")
            ? m(msg`Display (${{ name }})`)
            : m(msg`Window (${{ name }})`),
        })),
        { id: "cancel", label: m(msg`Cancel`), separatorBefore: true },
      ]);
      const source = sources.find(({ id }) => id === selected);
      return source && isCurrent() ? { video: source } : null;
    } finally {
      pending = false;
    }
  };
}

/** The picker answers a main-process request, so it cannot use the renderer's in-app menu. */
export const chooseFromNativeMenu =
  (window: Electron.BrowserWindow) =>
  (items: readonly ContextMenuItem[]): Promise<string | undefined> =>
    new Promise((resolve) => {
      let done = false;
      const finish = (id: string | undefined) => {
        if (done) return;
        done = true;
        resolve(id);
      };
      const template = items.flatMap((item): Electron.MenuItemConstructorOptions[] => [
        ...(item.separatorBefore === true ? [{ type: "separator" as const }] : []),
        { label: item.label, enabled: item.disabled !== true, click: () => finish(item.id) },
      ]);
      try {
        Electron.Menu.buildFromTemplate(template).popup({
          window,
          callback: () => finish(undefined),
        });
      } catch {
        finish(undefined);
      }
    });
