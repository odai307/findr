import { useId } from 'react';
import { cn } from '../lib/cn';

/**
 * The Findr mark: a magnifying glass (search) with a sparkle in the lens (AI answers), on an
 * indigo tile. Same drawing as public/favicon.svg.
 */
export function LogoMark({ size = 28, className }: { size?: number; className?: string }) {
  const gradient = `findr-bg-${useId()}`;
  return (
    <svg
      viewBox="0 0 64 64"
      width={size}
      height={size}
      className={cn('shrink-0', className)}
      aria-hidden
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#6366f1" />
          <stop offset="1" stopColor="#4338ca" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="14" fill={`url(#${gradient})`} />
      <circle cx="28" cy="28" r="13" fill="none" stroke="#fff" strokeWidth="5" />
      <path d="M37.5 37.5 48 48" stroke="#fff" strokeWidth="6" strokeLinecap="round" />
      <path
        d="M28 20.5C28.8 25.5 30.5 27.2 35.5 28 30.5 28.8 28.8 30.5 28 35.5 27.2 30.5 25.5 28.8 20.5 28 25.5 27.2 27.2 25.5 28 20.5Z"
        fill="#fff"
      />
    </svg>
  );
}

/** Mark + the name, for headers. */
export function Logo({ size = 28, className }: { size?: number; className?: string }) {
  return (
    <span className={cn('inline-flex items-center gap-2 font-semibold tracking-tight', className)}>
      <LogoMark size={size} />
      Findr
    </span>
  );
}
