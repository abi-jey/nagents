/** Keep the live region and its mark mounted while the phase label changes. */
export function ActivityStatus({ label, tone }: { label: string; tone: string }) {
  return <span className="activity-status" data-tone={tone}>
    {tone !== "neutral" && <svg className="activity-mark" aria-hidden="true" width="14" height="14" viewBox="0 0 16 16"
      fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      {tone === "active" && <>
        <circle cx="8" cy="8" r="6" opacity=".24" />
        <circle className="activity-sweep" cx="8" cy="8" r="6" pathLength="36"
          strokeDasharray={label === "Preparing" ? "3 9" : "12 24"} />
      </>}
      {tone === "complete" && <path className="activity-check" pathLength="1" d="m2.5 8 3.6 3.6L13.5 4" />}
      {tone === "pending" && <path d="M6 4v8m4-8v8" />}
      {tone === "error" && <path d="M8 3v6m0 3v.5" />}
    </svg>}
    <span key={label} className="activity-phase">{label}</span>
  </span>;
}
