import React from 'react';

export default function WildNextPricingPage() {
  const yearlyDiscount = 20;

  return (
    <section className="max-w-4xl mx-auto py-16 px-6">
      <h1 className="text-4xl font-serif">Simple studio licensing.</h1>
      <p className="mt-4 text-zinc-300">Pay once, deploy to Cloudflare Free Tier, and own every commit.</p>
      <p>{`Save ${yearlyDiscount}% on multi-site packs`}</p>
      <button type="button" className="mt-6 px-5 py-3 bg-red-700 text-white rounded">
        Reserve Studio Pass
      </button>
    </section>
  );
}
