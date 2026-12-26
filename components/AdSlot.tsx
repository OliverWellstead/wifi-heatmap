'use client';

/**
 * Ad container for free users. Pro members never see this block.
 * Put the ad code inside the marked spot later.
 */
export default function AdSlot({ pro, onOpenPro }: { pro: boolean; onOpenPro: () => void }) {
  if (pro) return null;
  return (
    <section className="panel ad-slot" aria-label="Ad">
      <div className="ad-slot-inner">
        <span className="ad-label">Ad</span>
        <p className="ad-copy">
          Ad space.{' '}
          <a
            href="#pro"
            onClick={(event) => {
              event.preventDefault();
              onOpenPro();
            }}
          >
            Get Pro for $2/month to remove ads.
          </a>
        </p>
        {/* Add the ad code here. It is hidden for Pro members. */}
      </div>
    </section>
  );
}
