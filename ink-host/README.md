# INK Launcher: the always-on host (alternative to Vercel), on Fly or on any plain Linux VM

One machine that never sleeps. The trade history (chart, trade list, 24h volume) is read from the chain and kept in Next's own
cache folder (`/app/.next/cache`), the same way as on Vercel; on a volume it survives a new image.
Nothing in this folder creates an account, an app, a token or a machine. CI builds this image and starts it on every
push (workflow `ink-image`), without deploying anywhere.

## Route A: Fly. What the owner does once (about 5 minutes, on the Fly account he chooses)

    fly apps create inklauncher
    fly volumes create ink_trades --app inklauncher --region cdg --size 1
    fly tokens create deploy --app inklauncher        # paste the value as the repo secret FLY_API_TOKEN (GitHub: Settings, Secrets, Actions)
    fly secrets set --app inklauncher KV_REST_API_URL=... KV_REST_API_TOKEN=...    # a NEW free Upstash database

Then run the workflow `ink-image` by hand (Actions, ink-image, Run workflow, deploy = yes). It builds off the Mac and
deploys this image. Then at Porkbun: point inklauncher.fun and www at the addresses `fly ips list --app inklauncher`
shows, and `fly certs add inklauncher.fun --app inklauncher` (and www).

## Route B: any plain Linux VM with Docker (for a free VM: Oracle Always Free, Google Cloud e2-micro)

The image is not tied to Fly. CI builds and starts it for both kinds of machine on every push:
`amd64` (Google Cloud e2-micro, most VMs) and `arm64` (Oracle's free Ampere machines). Pick the one matching `uname -m`
on the VM (`x86_64` = amd64, `aarch64` = arm64).

Size: the site idles at about 270 MB of memory in CI. A 1 GB machine (e2-micro) runs it with little room to spare;
2 GB or more is comfortable. Disk: 1 GB for the data folder is enough to start. Check the provider's free tier yourself.

1. Get the image onto the VM. Either run the workflow `ink-image` by hand with publish = yes (it pushes
   `ghcr.io/marddon25-debug/inkpad-ci/inklauncher:amd64` and `:arm64`; a package of a public repo, set it public once
   under the repo's Packages), or build it on any machine with 8 GB of memory:
   `cp ink-host/ink.build.env launchpad/web/ && docker build -f ink-host/Dockerfile -t inklauncher launchpad/web`
   The VM itself never builds (a build needs about 6 GB).
2. On the VM, once:

        sudo mkdir -p /srv/ink-data && sudo chmod 777 /srv/ink-data
        docker run -d --name ink --restart unless-stopped -p 8080:8080 \
          -v /srv/ink-data:/app/.next/cache \
          -e TRUSTED_PROXY_HEADERS=1 \
          -e KV_REST_API_URL=... -e KV_REST_API_TOKEN=... \
          --health-cmd "node -e \"fetch('http://127.0.0.1:8080/launchpad/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))\"" \
          --health-interval 30s --health-timeout 5s --health-retries 3 \
          ghcr.io/marddon25-debug/inkpad-ci/inklauncher:arm64        # or :amd64

   `/srv/ink-data` holds what was read of the chain and survives restarts and new images (losing it costs a slower first
   minute, nothing else). TRUSTED_PROXY_HEADERS=1: the visitor's address is taken from the proxy in front (step 3), so that
   limits count each visitor and not the proxy; leave it out when the machine is reached directly. `--restart unless-stopped` brings the
   site back after a crash or a reboot. `docker ps` shows `healthy` when the health check passes; the same address,
   `http://<vm>:8080/launchpad/api/health`, is the one to give an uptime monitor.
3. In front of it: HTTPS for inklauncher.fun. The simplest free way is Cloudflare (proxy on, origin port 8080 through
   a tunnel or an origin rule) or Caddy on the VM (`reverse_proxy 127.0.0.1:8080`, certificates automatic). Open only
   ports 80 and 443 in the provider's firewall.
4. A new version: `docker pull <image> && docker rm -f ink` and the same `docker run` again. The data folder stays.

CI runs exactly this `docker run` (with a temporary data folder) on both architectures and checks the pages, the health
check, and that it answers again after a restart. Nothing has been run on a real VM.

## Settings

Build (public, in ink.build.env): NEXT_PUBLIC_CHAINS, NEXT_PUBLIC_BASE_PATH, NEXT_PUBLIC_INKPAD_HOSTS,
NEXT_PUBLIC_WALLET_CHAINS, NEXT_PUBLIC_SITE_URL.
Run time (Fly secrets, or `-e` on a VM): KV_REST_API_URL, KV_REST_API_TOKEN. Optional: NEXT_PUBLIC_RPC_INK_MAINNET is a BUILD setting
(a free Ink RPC URL for browsers). TRADE_INDEXER=off or CACHE_WARMER=off stops the machine from keeping its pages ready.
No private key is needed by the site.

## Cost

A Fly machine and volume are paid by the hour and the gigabyte; see fly.io/docs/about/pricing for today's figures.
