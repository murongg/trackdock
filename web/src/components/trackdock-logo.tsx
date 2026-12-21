import { cn } from '@/lib/utils';

interface TrackdockLogoProps {
  className?: string;
}

/**
 * Trackdock Precision Sweep brand mark.
 * Uses theme-inverted surface tokens (`fill-foreground` chassis with `background` rings)
 * and Trackdock's signature emerald live telemetry sweep (`#10b981`) so it renders
 * crisply across dark/light themes from 16px favicon to hero scale.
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
      <rect width="64" height="64" rx="16" className="fill-foreground" />
      <path
        d="M49.5 29.2A17.7 17.7 0 1 1 34.8 14.5"
        className="stroke-background"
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
      <circle cx="32" cy="32" r="4.4" className="fill-background" />
      <circle cx="20.5" cy="20.5" r="2.6" className="fill-background" />
    </svg>
  );
}
