# VitePress development dependency remediation

Observed 2026-11-29 from Takos main `8c36b50` on the isolated dependency repair branch.

Bun 1.4.3 resolves the parent-scoped `vitepress>vite` override to Vite 6.4.6 and esbuild 0.25.12. Web uses Vite 8.4.0. The root lockfile uses version 3, and its installers in CI, Docker, and local Compose use Bun 1.4.3. The portable gate reads the lockfile and installed versions after the production build. It checks for stale Vite and esbuild copies, version drift in the reviewed subtree, and the Monaco DOMPurify marker. The standalone live validator rejects every Bun audit advisory.

A disposable SSD checkout passed a frozen install, eight focused tests with 21 assertions, and the offline validator against the installed dependencies and bundle. The docs build rendered 80 routes. The Web build produced one `takos.monaco-dompurify@3.4.17` marker and no legacy sanitizer marker. Type and lint checks passed with zero undeclared diagnostics.

In the same disposable checkout, `bunx vitepress dev docs --host 127.0.0.1 --port 5173 --strictPort` ran in a network-isolated namespace. Editing the scratch copy of `docs/get-started/local-development.md` produced `vitepress:pageData` and `file-changed` WebSocket events. Refetching the Markdown module returned HTTP 200 and included the edit. The scratch page was restored byte-for-byte. This proof covers local development notifications and the served module bytes. Browser repaint is still unverified.

A fresh full-lockfile audit found zero Vite or esbuild advisories. Its remaining 86 advisories span 19 packages. The standalone live validator still fails on those findings.
