import { AnalyticsView } from "./_components/AnalyticsView";

export const metadata = {
  title: "V4 Analytics — historical predictor view",
};

/**
 * Paradigm A lives at /v4-predictor/analytics.
 *
 * The week arrives as a plain search param so the page can be server-prerendered
 * with the right week already in the heading; the view itself is client-side
 * because overrides and the countdown are browser-only.
 */
export default async function AnalyticsPage({
  searchParams,
}: {
  searchParams: Promise<{ week?: string }>;
}) {
  const params = await searchParams;
  const raw = Number(params.week);
  const week = Number.isInteger(raw) && raw >= 1 && raw <= 38 ? raw : null;
  return <AnalyticsView initialWeek={week} />;
}
