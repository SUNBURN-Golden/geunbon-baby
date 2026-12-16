import { cache } from 'react';
import { dealMetadata } from '../../../lib/detail-metadata';
import { notFound } from 'next/navigation';
import { environment } from '../../../lib/db';
import { bundleItemsForDeal } from '../../../lib/deal-bundles';
import { campaignDetail } from '../../../lib/deals';
import { DealDetail } from '../_components';

export const dynamic = 'force-dynamic';

const loadDeal = cache(async (id: string) => {
  const nowMs = Date.now();
  return { deal: await campaignDetail(environment().DB, id, nowMs), nowMs };
});

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  const { deal, nowMs } = await loadDeal((await params).id);
  return dealMetadata(deal, nowMs);
}

export default async function DealDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { deal, nowMs } = await loadDeal((await params).id);
  if (!deal) notFound();
  const bundleItems = await bundleItemsForDeal(environment().DB, deal.id);
  return <DealDetail deal={deal} nowMs={nowMs} bundleItems={bundleItems} />;
}
