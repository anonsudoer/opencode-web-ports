# Third-party notices

The frontend is built from [OpenCode](https://github.com/anomalyco/opencode) at the commit in `compatibility.json`,
copyright (c) 2025 opencode, MIT licensed; its license is reproduced in `LICENSE`.

Release archives also include:

- `frontend/THIRD_PARTY_LICENSES.txt`: the license text of every npm package bundled into the frontend, generated
  from the build's sourcemaps by `scripts/build-frontend.mjs`.
- The fonts upstream ships itself (Inter, JetBrains Mono Nerd Font, SIL OFL 1.1). Their notices are shown in the app
  under Settings → About.
- `node_modules/`: `http-proxy`, `eventemitter3`, `follow-redirects` and `requires-port`, all MIT, each with its own
  license file.

This project is not an official OpenCode product or a supported OpenCode plugin.
