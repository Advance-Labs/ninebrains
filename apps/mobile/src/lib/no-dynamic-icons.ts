/**
 * Stands in for `lucide-react/dynamic`, which `@emdash/ui`'s primitives barrel reaches through its
 * `Icon`: one chunk per icon, 1,600 files to build and for the service worker to cache.
 * ponytail: `<Icon name>` renders nothing on the phone; import the named lucide icon when one is
 * needed.
 */
export const DynamicIcon = () => null;
