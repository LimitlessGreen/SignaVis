# xc-proxy

Cloudflare Worker that lets SignaVis (web app and Lite) download Xeno-canto audio.
Xeno-canto's `/<nr>/download` sends no CORS headers; this worker fetches one recording
and returns it with CORS for the SignaVis origins only. No logging, 1-day edge cache.

```sh
npx wrangler login     # once
npx wrangler deploy    # from this folder
```

The address (https://xc-proxy.beegreenx.de, see `wrangler.toml`) is set as `XC_PROXY_URL` in `src/ui/panels/xc-panel.ts`.
