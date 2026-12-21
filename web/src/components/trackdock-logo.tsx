import { cn } from '@/lib/utils';

interface TrackdockLogoProps {
  className?: string;
}

/**
 * Trackdock Precision Sweep brand mark.
 * Matches the active surface theme directly (dark obsidian chassis with white rings in dark mode,
 * crisp white chassis with obsidian rings in light mode) accented by emerald `#10b981`.
 */
export function TrackdockLogo({ className }: TrackdockLogoProps) {
  return (
    <svg
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className={cn('size-7 shrink-0', className)}
      aria-hidden="true"
    >
      <rect
        x="1.5"
        y="1.5"
        width="61"
        height="61"
        rx="15"
        className="fill-card stroke-border-strong"
        strokeWidth="2.5"
      />
      <path
        d="M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5"
        className="stroke-foreground"
        strokeWidth="4.2"
        strokeLinecap="round"
      />
      <path
        d="M41.8 33.4A10 10 0 1 1 30.6 22.2"
        stroke="#71717a"
        strokeWidth="3.8"
        strokeLinecap="round"
      />
      <path
        d="M32 32L44.2 19.8"
        stroke="#10b981"
        strokeWidth="4.2"
        strokeLinecap="round"
      />
      <circle cx="46.2" cy="17.8" r="4.2" fill="#10b981" />
      <circle cx="32" cy="32" r="4.4" className="fill-foreground" />
      <circle cx="20.5" cy="20.5" r="2.6" className="fill-foreground" />
    </svg>
  );
}
