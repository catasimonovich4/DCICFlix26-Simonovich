import { Fragment, type ReactNode } from 'react';
import { Link } from 'react-router';

// The assistant's subset of markdown: paragraphs, "-"/"*" and numbered lists, **bold**, *italics*
// and [[movie:<id>|Título]] links to the movie page. Everything becomes React text nodes, so any
// HTML the model writes is shown as plain text, never interpreted.

const INLINE = /\[\[movie:([0-9a-f]{24})\|([^\]]+)\]\]|\*\*(.+?)\*\*|\*(?=\S)(.+?)\*/g;
const BULLET = /^\s*[-*•]\s+(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;

function inline(text: string, onMovieClick?: () => void): ReactNode[] {
  const nodes: ReactNode[] = [];
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const [whole, id, title, bold, italic] = match;
    if (match.index > last) nodes.push(text.slice(last, match.index));
    const key = `${match.index}`;
    if (id && title) {
      nodes.push(
        <Link key={key} to={`/movies/${id}`} className="chat-movie-link" onClick={onMovieClick}>
          {title}
        </Link>,
      );
    } else if (bold !== undefined) {
      nodes.push(<strong key={key}>{inline(bold, onMovieClick)}</strong>);
    } else {
      nodes.push(<em key={key}>{inline(italic ?? '', onMovieClick)}</em>);
    }
    last = match.index + whole.length;
  }
  if (last < text.length) nodes.push(text.slice(last));
  return nodes;
}

type Block = { kind: 'p'; lines: string[] } | { kind: 'ul' | 'ol'; items: string[] };

function blocks(text: string): Block[] {
  const result: Block[] = [];
  for (const raw of text.split('\n')) {
    // Headings are not part of the subset: their text stays, in bold.
    const line = raw.replace(/^\s*#{1,6}\s+(.*)$/, '**$1**');
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    const current = result.at(-1);
    if (bullet || numbered) {
      const kind = bullet ? 'ul' : 'ol';
      const item = (bullet ?? numbered)![1]!;
      if (current?.kind === kind) current.items.push(item);
      else result.push({ kind, items: [item] });
    } else if (!line.trim()) {
      result.push({ kind: 'p', lines: [] });
    } else if (current?.kind === 'p') {
      current.lines.push(line);
    } else {
      result.push({ kind: 'p', lines: [line] });
    }
  }
  return result.filter((block) => (block.kind === 'p' ? block.lines.length > 0 : true));
}

/** `onMovieClick` runs when a movie link is followed (the panel closes on small screens). */
export function Markdown({ text, onMovieClick }: { text: string; onMovieClick?: () => void }) {
  return (
    <>
      {blocks(text).map((block, index) => {
        if (block.kind === 'p') {
          return (
            <p key={index}>
              {block.lines.map((line, lineIndex) => (
                <Fragment key={lineIndex}>
                  {lineIndex > 0 && <br />}
                  {inline(line, onMovieClick)}
                </Fragment>
              ))}
            </p>
          );
        }
        const List = block.kind;
        return (
          <List key={index}>
            {block.items.map((item, itemIndex) => (
              <li key={itemIndex}>{inline(item, onMovieClick)}</li>
            ))}
          </List>
        );
      })}
    </>
  );
}
