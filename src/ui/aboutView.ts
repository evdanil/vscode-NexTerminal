import * as vscode from "vscode";
import { repositoryBlobUrl, repositoryRootUrl } from "../utils/repositoryLinks";
import { escapeHtml } from "./shared/escapeHtml";

function renderAbout(version: string, email: string): string {
  // The same provider runs on desktop and in the browser extension host.
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  const nonce = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  const links = [
    { label: "Website", url: "https://marketplace.visualstudio.com/items?itemName=sentriflow.vscode-nexterminal" },
    { label: "Documentation", url: repositoryBlobUrl("docs/README.md") },
    { label: "GitHub", url: repositoryRootUrl() },
    { label: "Email", url: `mailto:${email}` },
    { label: "Get Started", url: repositoryBlobUrl("README.md#quick-start") }
  ];

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'">
  <title>About Nexus Terminal</title>
  <style nonce="${nonce}">
    body {
      margin: 0;
      padding: 7px 14px 6px;
      line-height: 1.4;
    }
    dl {
      display: grid;
      grid-template-columns: max-content minmax(0, 1fr);
      gap: 2px 12px;
      margin: 0 0 7px;
    }
    dt { color: var(--vscode-descriptionForeground); }
    dd {
      margin: 0;
      overflow-wrap: anywhere;
    }
    nav {
      display: flex;
      flex-wrap: wrap;
      gap: 3px 12px;
    }
    a:focus-visible { outline: 1px solid var(--vscode-focusBorder); }
  </style>
</head>
<body>
  <dl>
    <dt>Extension</dt>
    <dd>${escapeHtml(version)}</dd>
    <dt>Author</dt>
    <dd>Evgeny Danilchenko</dd>
    <dt>Contact</dt>
    <dd>${escapeHtml(email)}</dd>
  </dl>
  <nav aria-label="Nexus Terminal resources">
    ${links.map(({ label, url }) => `<a href="${escapeHtml(url)}">${label}</a>`).join("\n    ")}
  </nav>
</body>
</html>`;
}

export function registerAboutView(context: vscode.ExtensionContext): void {
  context.subscriptions.push(vscode.window.registerWebviewViewProvider("nexusAbout", {
    resolveWebviewView({ webview }) {
      const { version, author } = context.extension.packageJSON as { version: string; author: { email: string } };
      webview.options = { localResourceRoots: [] };
      webview.html = renderAbout(version, author.email);
    }
  }));
}
