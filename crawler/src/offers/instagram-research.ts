import type { CollectorStore } from '../store';
import { recordSocial } from './social';
import type { CaptionOffer } from '../ig-research/parse';

export type InstagramResearch = CaptionOffer & {
  source_type: 'instagram_post';
  seller_handle: string;
  published_at: string | null;
  caption_excerpt: string;
};

export function submitInstagramResearch(store: CollectorStore, url: string, caption: string, capturedAt: string, capture: InstagramResearch) {
  return recordSocial(store, {
    source_url: url, text: caption, captured_at: capturedAt, account: capture.seller_handle, kind: 'post',
  }, id => {
    store.db.prepare("INSERT INTO offer_instagram_research(observation_id,source_type,capture,observed_at) VALUES (?,'instagram_post',?,?) " +
      'ON CONFLICT(observation_id) DO UPDATE SET capture=excluded.capture,observed_at=excluded.observed_at,processed_at=NULL ' +
      'WHERE excluded.observed_at>offer_instagram_research.observed_at')
      .run(id, JSON.stringify(capture), Date.parse(capturedAt));
  });
}
