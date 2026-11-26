import type { Metadata } from 'next';
import { BRAND } from '@/lib/brand';
import { TalkHome } from '@/components/talk/TalkHome';

export const metadata: Metadata = {
  title: BRAND.product,
  description: BRAND.description,
  alternates: { canonical: '/' },
};

interface HomeProps {
  searchParams: Promise<{ q?: string; view?: string; f?: string }>;
}

/**
 * THE ASTRA HOME (TALK_CONCEPT v0.1 s2). Signed-out door vs. the messaging view is resolved client-side in
 * <TalkHome> - session state and the live conversation list both need the browser's Supabase client (SSR has
 * no `auth.uid()`), matching the pattern the VOTE Composer already established.
 *
 * `?q=` (sidebar search), `?view=` (toolbar tab) and `?f=` (Messages filter) are read here and handed down as
 * seeds; <TalkHome> reads the live URL once mounted.
 */
export default async function TalkHomePage({ searchParams }: HomeProps) {
  const { q, view, f } = await searchParams;
  return <TalkHome initialSearch={q} initialView={view} initialFilter={f} />;
}
