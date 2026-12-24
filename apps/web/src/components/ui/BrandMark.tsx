export function BrandMark({
  compact = false,
}: {
  compact?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2.5">
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="30"
        height="30"
        viewBox="0 0 64 64"
        fill="none"
        className="shrink-0"
        aria-hidden="true"
      >
        <rect
          x="2"
          y="2"
          width="60"
          height="60"
          rx="16"
          fill="#161915"
          stroke="#9AB956"
          strokeOpacity="0.4"
          strokeWidth="2.5"
        />
        <rect x="19" y="16" width="5" height="32" rx="2.5" fill="#F4F6F2" />
        <path
          d="M27.5 32.5L41.8 17.6C42.9 16.5 44.8 16.5 45.9 17.6C47 18.7 47 20.6 45.9 21.7L35.4 32.5L45.9 42.3C47 43.4 47 45.3 45.9 46.4C44.8 47.5 42.9 47.5 41.8 46.4L27.5 32.5Z"
          fill="#F4F6F2"
        />
        <circle cx="43.5" cy="17.5" r="4.5" fill="#9AB956" />
      </svg>
      {!compact && (
        <span className="font-display text-[15px] font-bold tracking-[-0.025em] text-text-primary sm:text-base">
          krikbuzz<span className="text-accent">.live</span>
        </span>
      )}
    </span>
  );
}
