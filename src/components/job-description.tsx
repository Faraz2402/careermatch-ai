import { cx } from "@/lib/format";
import { descriptionBlocks } from "@/lib/jobs/format-description";

/** The whole posting, laid out with its headings and bullet lists. */
export function JobDescription({ text, className }: { text: string; className?: string }) {
  const blocks = descriptionBlocks(text);
  if (!blocks.length) return <p className={cx("text-sm text-slate-500", className)}>No description provided by the source.</p>;
  return (
    <div className={cx("space-y-3 leading-7 break-words text-slate-700", className)}>
      {blocks.map((b, i) =>
        b.type === "list" ? (
          <ul key={i} className="list-disc space-y-1 pl-5">{b.items.map((t, k) => <li key={k}>{t}</li>)}</ul>
        ) : b.type === "heading" ? (
          <h3 key={i} className="pt-2 font-semibold text-slate-900">{b.text}</h3>
        ) : (
          <p key={i}>{b.text}</p>
        ),
      )}
    </div>
  );
}
