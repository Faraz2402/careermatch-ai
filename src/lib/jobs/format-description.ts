import { htmlToText } from "./util";

export type DescriptionBlock = { type: "heading" | "text"; text: string } | { type: "list"; items: string[] };

const BULLET = /^(?:[•▪●◦‣·*–—-]|o(?=\s{2,}))\s*(?=\S)/;

function isHeading(line: string, next: string | undefined, afterGap: boolean) {
  if (line.length > 80 || !next || /[.!?,;]$/.test(line)) return false;
  if (/:$/.test(line)) return line.split(/\s+/).length <= 9;
  if (/[A-Z]{3}/.test(line) && line === line.toUpperCase()) return true;
  return afterGap && line.length <= 50 && /^[A-Z]/.test(line) && line.split(/\s+/).length <= 6 && !/\d{3}|@|:/.test(line);
}

/** Split a posting's plain text into headings, paragraphs and bullet lists. All of the text is kept. */
export function descriptionBlocks(raw: string): DescriptionBlock[] {
  // Some feeds leave tags or encoded characters behind.
  const clean = /<\/?(?:p|br|div|ul|ol|li|strong|b|em|span|h[1-6])\b[^>]*>|&(?:amp|nbsp|lt|gt|quot|#\d+|#x[\da-f]+);/i.test(raw) ? htmlToText(raw) : raw;
  const lines = clean.replace(/\r/g, "").replace(/\u00a0/g, " ").split("\n").map((l) => l.trim());
  const blocks: DescriptionBlock[] = [];
  let gap = true;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (!line) {
      gap = true;
      continue;
    }
    // A bullet mark alone on its line belongs to the line below it.
    if (/^[•▪●◦‣·*–—-]$/.test(line)) {
      let j = i + 1;
      while (j < lines.length && !lines[j]) j++;
      if (j >= lines.length) break;
      line = `• ${lines[j].replace(BULLET, "")}`;
      i = j;
    }
    const last = blocks[blocks.length - 1];
    if (BULLET.test(line) && !/^-?\d/.test(line)) {
      const item = line.replace(BULLET, "");
      if (last?.type === "list") last.items.push(item);
      else blocks.push({ type: "list", items: [item] });
    } else blocks.push({ type: isHeading(line, lines.slice(i + 1).find(Boolean), gap) ? "heading" : "text", text: line });
    gap = false;
  }
  return blocks;
}
