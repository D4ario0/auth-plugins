import { HomeLayout } from 'fumadocs-ui/layouts/home';
import { Provider, type ProviderProps } from '@/components/provider';
import { baseOptions } from '@/lib/layout.shared';
import { docsRoute } from '@/lib/shared';

/**
 * The React island of pages in the home layout, the content is passed as children.
 */
export function Home({ children, ...props }: ProviderProps) {
  return (
    <Provider {...props}>
      <HomeLayout {...baseOptions()}>{children}</HomeLayout>
    </Provider>
  );
}

export function NotFound(props: ProviderProps) {
  return (
    <Home {...props}>
      <div className="mx-auto w-full max-w-6xl px-6 py-20">
        <h1 className="text-3xl font-semibold">This page does not exist</h1>
        <a className="mt-4 inline-block underline underline-offset-4" href={docsRoute}>
          See what is here
        </a>
      </div>
    </Home>
  );
}
