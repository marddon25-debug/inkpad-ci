// Shown instantly on navigation to /create while the (large, client-side) studio loads and
// hydrates, so the route never flashes a blank frame. Mirrors the studio's header + two-column
// shape at desktop width and collapses to one column on a phone. Pure markup: no client JS.
export default function CreateLoading() {
  return (
    <div aria-busy="true" aria-label="Loading the launch studio" className="mx-auto max-w-[1120px]">
      <div className="mb-6">
        <div className="skeleton mb-2 h-3 w-24 rounded" />
        <div className="skeleton h-9 w-72 max-w-full rounded-lg" />
      </div>
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1.55fr)_minmax(0,1fr)]">
        <div className="flex flex-col gap-4">
          {[0, 1, 2].map((i) => (
            <div key={i} className="glass p-5">
              <div className="skeleton mb-4 h-4 w-40 rounded" />
              <div className="skeleton mb-3 h-11 w-full rounded-lg" />
              <div className="skeleton mb-3 h-11 w-full rounded-lg" />
              <div className="skeleton h-11 w-2/3 rounded-lg" />
            </div>
          ))}
        </div>
        <div className="hidden lg:block">
          <div className="glass p-5">
            <div className="skeleton mb-4 h-24 w-full rounded-xl" />
            <div className="skeleton mb-2 h-3 w-full rounded" />
            <div className="skeleton mb-2 h-3 w-5/6 rounded" />
            <div className="skeleton mb-5 h-3 w-2/3 rounded" />
            <div className="skeleton h-11 w-full rounded-lg" />
          </div>
        </div>
      </div>
    </div>
  );
}
