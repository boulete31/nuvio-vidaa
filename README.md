# Nuvio VIDAA layer and local service (unofficial)

This repository shares the VIDAA OS work done for Nuvio TV Smart on a Hisense M2SE Pro (HL5QPRO, VIDAA U09.61, firmware V0000.09.61U.Q0730). It is a community experiment, not an official Nuvio distribution or installer, and it has only been tested on that one TV.

## Contents

- `layer/layer-vidaa-1.8.3.patch`: the VIDAA platform layer as a patch against NuvioTVSmart tag `1.8.3` (81 files changed, 4,397 insertions). Apply it to a clean checkout:

  ```bash
  git clone https://github.com/NuvioMedia/NuvioTVSmart.git
  cd NuvioTVSmart
  git checkout 1.8.3
  git apply /path/to/layer-vidaa-1.8.3.patch
  npm ci
  node scripts/build.mjs
  node scripts/package-vidaa.mjs
  ```

- `service/nuvio-svc.js`: the local service (v12). It runs on the TV's Node.js under the normal app uid, listens only on `127.0.0.1:8880`, serves the web build from `/APPS/nuvio-app`, and provides a small `/range` proxy.
- `service/nuvio3d.js` and `service/porte-4d.js`: the optional relay loaded by the service through `POST /4d` (DLNA/3D bridge, plugin relay, embedded subtitle extraction, home automation hooks). The home automation and IR hooks are disabled by default and are configured with environment variables:
  - `NUVIO_HA_HOST`, `NUVIO_HA_PORT` (default `8123`)
  - `NUVIO_HA_WEBHOOK_MEDIA` (default `nuvio_media`)
  - `NUVIO_HA_WEBHOOK_HEADSET` (default `nuvio_headset`)
  - `NUVIO_HA_WEBHOOK_PRELOAD` (default `nuvio_preloaded_apps`)
  - `NUVIO_IR_HOST`, `NUVIO_IR_PORT` (default `8089`), `NUVIO_IR_BODY`

Not included: a one-click installer, any file read from the TV, or the TV's own `serviceinfo.json` and `Appinfo.json`.

## How the TV side works

On the tested firmware the service is registered as an `ExtJSService` / `autoStart` entry in `/APPS/pkgs/serviceinfo.json`, and the launcher tile is an entry in `/APPS/websdk/Appinfo.json`. Files are written under `/APPS` through the TV's built-in fetcher (`127.0.0.1:9009`) from its built-in browser. These are undocumented internal interfaces: a firmware update may close them, and a bad write to those JSON files can affect other apps. This is not a supported install path for Nuvio.

Security note: this service is an early version. It binds to `127.0.0.1` only, but it does not check `Host` or `Origin` on `/range` and several relay or read routes, and some JSON routes send `Access-Control-Allow-Origin: *`. Loopback binding does not protect against other pages opened in the TV browser. Hardening is planned but not done in this version.

## Results on the tested TV

- Nuvio runs from TV disk after a full power cycle with the computer and phone off, as long as the TV keeps an active network link. The stock launcher refuses all tiles when the network link is down completely.
- Embedded subtitle extraction (SRT and PGS) and the local Range proxy were validated on this TV. P2P playback is disabled in the VIDAA layer.
- Browser test and full stock-device report: https://github.com/NuvioMedia/NuvioTVSmart/issues/2339

## License

The original code in this repository is licensed under GPL-3.0, the same license as NuvioTVSmart. See [LICENSE](LICENSE) and [NOTICE](NOTICE) for third-party components and credits.
