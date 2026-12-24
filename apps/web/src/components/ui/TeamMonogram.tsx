function getInitials(name: string): string {
  const words = name
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 0);
  if (words.length === 0) return "?";
  if (words.length === 1) return words[0]!.slice(0, 2).toUpperCase();
  return `${words[0]![0] ?? ""}${words[1]![0] ?? ""}`.toUpperCase();
}

export function TeamMonogram({
  name,
  active = false,
  size = "md",
}: {
  name: string;
  active?: boolean;
  size?: "sm" | "md" | "lg";
}) {
  const dims =
    size === "sm"
      ? "h-7 w-7 text-[10px]"
      : size === "lg"
        ? "h-11 w-11 text-sm"
        : "h-9 w-9 text-xs";

  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full border font-display font-bold tracking-tight ${dims} ${
        active
          ? "border-accent-border bg-accent-soft text-[#d4e7a6]"
          : "border-border-subtle bg-canvas-subtle text-text-secondary"
      }`}
    >
      {getInitials(name)}
    </span>
  );
}
