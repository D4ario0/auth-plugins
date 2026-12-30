import type { APIRoute, GetStaticPaths, InferGetStaticPropsType } from 'astro';
import { base } from '@/lib/shared';
import { docsLlms } from '@/lib/source';

export const prerender = true;

/** `file` has the base in it when it comes from a page, and Astro adds the base by itself. */
export const getStaticPaths = (async () =>
  (await docsLlms.files()).map((file) => ({
    params: {
      path: decodeURI(file.startsWith(`${base}/`) ? file.slice(base.length + 1) : file.slice(1)),
    },
    props: { file },
  }))) satisfies GetStaticPaths;

type Props = InferGetStaticPropsType<typeof getStaticPaths>;

export const GET: APIRoute<Props> = async ({ props }) => (await docsLlms.serve(props.file))!;
