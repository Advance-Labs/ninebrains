/** Ninebrains: a link someone else wrote. `https:` only, opened after a confirm with the full URL. */
import { Button } from '@emdash/ui/react/primitives';
import { confirmOpenExternalLink } from '@core/features/workbench/api/browser/open-external-link';

const isHttps = (url: string) => URL.canParse(url) && new URL(url).protocol === 'https:';

export function HostLink({ url }: { url: string | null | undefined }) {
  if (!url || !isHttps(url)) return null;
  return (
    <Button size="xs" variant="ghost" onClick={() => confirmOpenExternalLink(url)}>
      Open source
    </Button>
  );
}
