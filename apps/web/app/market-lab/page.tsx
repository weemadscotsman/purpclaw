export const dynamic = 'force-dynamic';

export default function MarketLabPage() {
  return (
    <div style={{ height: 'calc(100vh - 24px)', minHeight: 720 }}>
      <iframe
        title="ProofMesh Market Lab"
        src="/proofmesh/market-lab.html"
        style={{ width: '100%', height: '100%', border: 0, display: 'block' }}
      />
    </div>
  );
}
