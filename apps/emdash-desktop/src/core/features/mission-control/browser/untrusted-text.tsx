/**
 * Text someone else wrote (an agent, an issue, a tool call). Plain text only, so nothing in it
 * loads, links or runs, in a box that sets it apart from the app's own words (F20).
 */
export function UntrustedText({ text }: { text: string }) {
  return (
    <pre
      data-testid="untrusted-text"
      className="max-h-64 overflow-auto rounded-md border border-dashed border-border bg-background-secondary p-2 text-xs wrap-break-word whitespace-pre-wrap text-foreground-muted"
    >
      {text}
    </pre>
  );
}
