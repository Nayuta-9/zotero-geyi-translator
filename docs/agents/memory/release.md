# Zotero plugin

- Repository `Nayuta-9/zotero-geyi-translator`.
- Use Geyi `/v1/*` API and browser/device authorization; preserve credential/API contracts.
- Changes to `src/` or `addon/` require a version bump before release; never replace a release with the same version.
- Publish and verify both tag/GitHub Release XPI and `npm run publish:web` updater files.
- Update metadata/hash must match the exact distributed XPI and link.
- Verify store destination/scraper contract before an authorized submission.
- Build requirements: valid git+https repo URL, generated typings excluded, esbuild postinstall enabled. Billing estimates use current mode-specific backend settlement.
