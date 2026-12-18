// Shown instantly while the (client-side) swap page loads and hydrates, so the route never
// flashes a blank frame on navigation. Mirrors the single swap card. Pure markup, no client JS.
export default function SwapLoading() {
  return (
    <div aria-busy="true" aria-label="Loading swap" className="mx-auto max-w-md">
      <div className="skeleton mb-4 h-8 w-32 rounded-lg" />
      <div className="glass p-4">
        <div className="skeleton mb-2 h-3 w-20 rounded" />
        <div className="skeleton mb-4 h-16 w-full rounded-xl" />
        <div className="mx-auto mb-4 h-9 w-9 rounded-full skeleton" />
        <div className="skeleton mb-2 h-3 w-20 rounded" />
        <div className="skeleton mb-5 h-16 w-full rounded-xl" />
        <div className="skeleton h-12 w-full rounded-lg" />
      </div>
    </div>
  );
}
