/** The approved thing itself, and text written by others. Nothing here can load or run anything. */
import type { BoundPayload } from '@emdash/core/runtimes/factory/api';
import { Text } from '@emdash/ui/react/primitives';
import { useLayoutEffect, useRef } from 'react';
import ReactMarkdown, { type Components } from 'react-markdown';
import { flagText, reveal } from './text';

/** Raw HTML stays text (react-markdown's default without `rehype-raw`); links and images too. */
const inert: Components = {
  a: ({ href, children }) => (
    <span>
      {children} ({href})
    </span>
  ),
  img: ({ src, alt }) => (
    <span>
      ![{alt}]({String(src)})
    </span>
  ),
};

export function Markdown({ text }: { text: string }) {
  return (
    <div className="body">
      {/* The URL is only ever shown, so it is shown whole, `javascript:` included. */}
      <ReactMarkdown components={inert} urlTransform={(url) => url}>
        {reveal(text)}
      </ReactMarkdown>
    </div>
  );
}

export function UntrustedText({ text }: { text: string }) {
  return (
    <section className="untrusted" aria-label="Text from outside">
      <Text variant="caption">Written by someone else. Not from Ninebrains.</Text>
      <pre>{reveal(text)}</pre>
    </section>
  );
}

/** A share of the screen, because the notch, the home bar and the buttons take the rest. */
const SCREEN_SHARE = 0.75;

/** `onFits(false)` until the whole input has been measured to fit on one screen (F20). */
function ToolInput({ json, onFits }: { json: string; onFits: (fits: boolean) => void }) {
  const ref = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const element = ref.current!;
    const measure = () => onFits(element.scrollHeight <= window.innerHeight * SCREEN_SHARE);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      onFits(false);
    };
  }, [json, onFits]);
  return <pre ref={ref}>{reveal(json)}</pre>;
}

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;

function DraftText({ text }: { text: string }) {
  const parts = flagText(reveal(text));
  const count = (flag: 'link' | 'mention') => parts.filter((part) => part.flag === flag).length;
  const found = [
    count('link') && plural(count('link'), 'link'),
    count('mention') && plural(count('mention'), 'mention'),
  ].filter(Boolean);
  return (
    <>
      <pre>
        {parts.map((part, index) =>
          part.flag ? <mark key={index}>{part.text}</mark> : <span key={index}>{part.text}</span>
        )}
      </pre>
      {found.length > 0 && <Text>Contains {found.join(' and ')}</Text>}
    </>
  );
}

function Facts({ facts }: { facts: Record<string, string | null> }) {
  return (
    <dl>
      {Object.entries(facts).map(
        ([name, value]) =>
          value !== null && (
            <div key={name}>
              <dt>{name}</dt>
              <dd>{reveal(value)}</dd>
            </div>
          )
      )}
    </dl>
  );
}

export function Payload({
  bound,
  onFits,
}: {
  bound: BoundPayload;
  onFits: (fits: boolean) => void;
}) {
  switch (bound.type) {
    case 'tool':
      return (
        <section className="payload" aria-label="What you approve">
          <Facts facts={{ Agent: bound.provider, Tool: bound.toolName }} />
          <ToolInput json={bound.inputJson} onFits={onFits} />
        </section>
      );
    case 'draft': {
      const { source, container, thread } = bound.target;
      return (
        <section className="payload" aria-label="What you approve">
          <Facts facts={{ To: source, In: container, Thread: thread }} />
          <DraftText text={bound.text} />
        </section>
      );
    }
    case 'subject':
      return (
        <section className="payload" aria-label="What this is about">
          <Facts facts={{ About: bound.key }} />
        </section>
      );
  }
}
