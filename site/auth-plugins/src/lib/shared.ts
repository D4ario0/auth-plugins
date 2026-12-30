import { createGetUrl } from 'fumadocs-core/source';

export const appName = 'auth-plugins';
/** Everything is under it, without a slash at the end. */
export const base = import.meta.env.BASE_URL.replace(/\/$/, '');
export const docsRoute = `${base}/docs`;
export const docsImageRoute = `${base}/og/docs`;

export const gitConfig = {
  user: 'D4ario0',
  repo: 'auth-plugins',
  branch: 'main',
};

const getImageUrl = createGetUrl(docsImageRoute);

export function getPageImageUrl(page: { slugs: string[]; locale?: string }) {
  const segments = [...page.slugs, 'image.webp'];

  return { segments, url: getImageUrl(segments, page.locale) };
}
