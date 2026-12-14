import React from 'react';

const METRICS = [
  { label: 'Edge Latency', value: '12ms' },
  { label: 'CMS Overhead', value: '0 KB' },
];

export default function WildNextHomePage() {
  const shippedCount = 18;
  const openForWork = true;
  const dynamicHref = '/intake';

  return (
    <main className="min-h-screen bg-zinc-950 text-zinc-100 px-8 py-16">
      <header className="max-w-3xl">
        <span className="font-mono text-xs uppercase text-amber-400">Meridian Digital Craft</span>
        <h1 className="mt-4 text-5xl font-serif tracking-tight">
          Ship Next.js sites clients can edit safely.
        </h1>
        <p className="mt-5 text-zinc-300 leading-relaxed">
          No headless CMS subscriptions, no fragile page builders, and no accidental layout regressions.
        </p>
        <div className="mt-8 flex gap-4">
          <a href="/pricing" className="bg-red-700 px-5 py-2.5 text-white rounded">
            See studio pricing
          </a>
          <a href='/case-studies' className='border border-zinc-700 px-5 py-2.5 rounded'>
            Read client stories
          </a>
          <a href={dynamicHref} className="underline">
            Schedule discovery call
          </a>
        </div>
      </header>

      <section className="mt-14">
        <img src="/assets/studio-desk.png" alt="Minimalist desk with optical loupe" />
        <p>
          Trusted by <strong>independent agencies</strong> across three continents.
        </p>
        <h2>{`${shippedCount} launches this year`}</h2>
        <p>{openForWork ? 'Accepting new retainers' : 'Fully booked'}</p>
        <small>Crafted in Portland &amp; Tokyo</small>
        <ul className="mt-6 grid grid-cols-2 gap-4">
          {METRICS.map((m) => (
            <li key={m.label} className="border p-4">
              <span>{m.label}</span>
            </li>
          ))}
        </ul>
      </section>
    </main>
  );
}
