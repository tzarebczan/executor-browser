/** The extension mark, drawn inline so that it is sharp at every size. */
export function Brand({ page }: { readonly page?: string }) {
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <svg viewBox="0 0 32 32" className="size-7 shrink-0" aria-hidden>
        <rect width="32" height="32" rx="8" fill="#0b0d10" />
        <rect
          x="6"
          y="8"
          width="20"
          height="13"
          rx="2.5"
          fill="none"
          stroke="#f2a65a"
          strokeWidth="2"
        />
        <path d="M11 25h10" stroke="#f2a65a" strokeWidth="2" strokeLinecap="round" />
      </svg>
      <h1 className="truncate text-[15px] font-semibold tracking-[-0.02em]">
        Tank Browser
        {page && <span className="font-normal text-muted-foreground"> {page}</span>}
      </h1>
    </div>
  );
}
