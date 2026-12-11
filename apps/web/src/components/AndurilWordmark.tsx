import type { SVGProps } from "react";

/**
 * Geometric sword-star emblem for Anduril (Flame of the West).
 * Uses `currentColor` so it adapts cleanly to light, dark, and custom themes.
 */
export function AndurilWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 24 24" fill="none" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M12 2L14.3 9.2L21 12L14.3 14.8L12 22L9.7 14.8L3 12L9.7 9.2L12 2Z"
        fill="currentColor"
      />
      <path
        d="M12 6.2L13.1 10.9L17.8 12L13.1 13.1L12 17.8L10.9 13.1L6.2 12L10.9 10.9L12 6.2Z"
        fill="var(--background, #ffffff)"
        fillOpacity="0.28"
      />
    </svg>
  );
}
