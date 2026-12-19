# @kramahq/runner-install

## 0.1.0

### Minor Changes

- eccd8f5: Add the one-command runner installers: the server serves `GET /install.sh` and `GET /install.ps1` with its public URL written in (`--public-url`), downloading the runner from `--runner-release-url` (default: the project's releases), checking its SHA-256 and installing it in the user's own folder without administrator rights.
- 84aec31: The runner updates itself, driven by the server and verified by the runner. A small launcher (the installed `krama`) starts the current version from `runner/versions/<v>/`, switches to a newer one the runner unpacked, and goes back to the previous version when the new one does not connect and pass its health check within two minutes. The runner builds the release address itself from a fixed host, checks the minisign signature of the release manifest against a key built into the program and the SHA-256 of the file, never goes to an older version, stops taking new runs, lets active runs finish within ten minutes and restarts. `scripts/release-sign.mjs` signs and publishes a release in the pipeline (the key comes from the environment). The install scripts check the signature of `SHA256SUMS`. Wrappers pinned by a backend descriptor are installed by the runner into its own folder on first use with the user's npm, and the provider CLI versions are reported.
