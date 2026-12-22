/**
 * The icon as a link tag for the pages the gateway serves (docs/brand/README.md).
 * It is inlined so that no page needs one more route or a file from disk.
 */
export const ICON_SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#0f172a"/><path fill="#f5b83d" fill-rule="evenodd" transform="translate(3.6 3.5) scale(.78)" d="M10.6 6H28.6A1.6 1.6 0 0 1 30.2 7.6v2.7a1.6 1.6 0 0 1-1.3 1.57c-3 .6-4.6 2.4-4.6 5 0 1.9.9 3.1 2.3 4a1.6 1.6 0 0 1 .74 1.35v2.18a1.6 1.6 0 0 1-1.6 1.6H8.66a1.6 1.6 0 0 1-1.6-1.6v-2.18a1.6 1.6 0 0 1 .74-1.35c1.4-.9 2.3-2.1 2.3-4 0-2.3-1.3-3.7-3.5-4.2C4 12.1 2.2 10.3 1.3 7.7A1.28 1.28 0 0 1 2.5 6ZM17.2 9.7a2.9 2.9 0 0 1 1.45 5.41l.76 4.9a.95.95 0 0 1-.94 1.09h-2.54a.95.95 0 0 1-.94-1.09l.76-4.9A2.9 2.9 0 0 1 17.2 9.7Z"/></svg>';

export const ICON_LINK = `<link rel="icon" type="image/svg+xml" href="data:image/svg+xml;base64,${Buffer.from(ICON_SVG).toString("base64")}">`;
