# Third-party notices

These notices record the provenance and licenses of third-party runtime assets bundled directly in this repository. The first-party MIT license is in the repository-root `LICENSE`.

External npm packages installed from the independent lockfile remain separate dependencies with their own package licenses. This file is not an exhaustive attribution list for the entire dependency tree.

## libsodium.js

- Project: libsodium.js
- Package/distribution: `libsodium-wrappers-sumo` and the browsers-sumo `sodium.js` distribution
- Version: 0.7.15
- Upstream: https://github.com/jedisct1/libsodium.js/tree/0.7.15
- License: ISC
- Full license text: `licenses/libsodium-LICENSE.txt`
- Source used by the reviewed asset: https://raw.githubusercontent.com/jedisct1/libsodium.js/0.7.15/dist/browsers-sumo/sodium.js
- Asset SHA-256: `f7c7ff500e6aa4ad3a9a110a7986627172aef90c6cf9a6b6507a8e3ebb19b686`

## StreamSaver.js

- Project: StreamSaver.js
- Package: `streamsaver`
- Version: 2.0.6
- Upstream: https://github.com/jimmywarting/StreamSaver.js/tree/v2.0.6
- Registry artifact: https://registry.npmjs.org/streamsaver/-/streamsaver-2.0.6.tgz (`dist.shasum=869d2347dd70191e0ac888d52296956a8cba2ed9`)
- License: MIT, copyright (c) 2016 Jimmy Karl Roland Wärting
- Full license text: `licenses/streamsaver-LICENSE.txt`
- Distribution note: the installed package is version 2.0.6; its `streamSaver.version.full` field still says 2.0.5. The contract pins the package version, not that legacy display field.
- `StreamSaver.js` SHA-256: `a110f78e0b092481dc372901c4d57ae50681d773bc9d55e62356f9a22f17e24b`
- `mitm.html` SHA-256: `abc6c853b214aebc57d1abb5d384ce323483119daf813b0ec5f8289f46968e69`
- `sw.js` SHA-256: `918198fbbd810b63fdedcdb52ef3e1a3b4dd4ae2a9409e2f89487cc93c3b89aa`

All three StreamSaver files are extracted byte-for-byte from the installed `streamsaver@2.0.6` package. No pre-built application dist is used as their source. The package itself is MIT licensed.
