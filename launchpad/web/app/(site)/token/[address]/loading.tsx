// Shown instantly while the (client-side) token page loads and hydrates, so the hot
// home -> token navigation never flashes a blank frame. Pure markup, no client JS.
export default function TokenLoading() {
  return (
    <div aria-busy="true" aria-label="Loading token" className="space-y-4">
      <div className="flex items-center gap-3">
        <div className="skeleton h-12 w-12 rounded-full" />
        <div className="space-y-2">
          <div className="skeleton h-5 w-40 rounded" />
          <div className="skeleton h-3 w-24 rounded" />
        </div>
        <div className="ml-auto flex gap-2">
          <div className="skeleton h-8 w-20 rounded-lg" />
          <div className="skeleton h-8 w-20 rounded-lg" />
        </div>
      </div>
      <div className="grid gap-4 lg:grid-cols-[1fr_340px]">
        <div className="space-y-4">
          <div className="glass p-4"><div className="skeleton h-72 w-full rounded-xl" /></div>
          <div className="glass p-4 space-y-2">
            {[0, 1, 2, 3, 4].map((i) => <div key={i} className="skeleton h-9 w-full rounded" />)}
          </div>
        </div>
        <div className="space-y-4">
          <div className="glass p-4">
            <div className="skeleton mb-3 h-9 w-full rounded-lg" />
            <div className="skeleton mb-2 h-3 w-16 rounded" />
            <div className="skeleton mb-4 h-14 w-full rounded-xl" />
            <div className="skeleton h-12 w-full rounded-lg" />
          </div>
          <div className="glass p-4 space-y-2">
            <div className="skeleton h-3 w-24 rounded" />
            {[0, 1, 2].map((i) => <div key={i} className="skeleton h-7 w-full rounded" />)}
          </div>
        </div>
      </div>
    </div>
  );
}
