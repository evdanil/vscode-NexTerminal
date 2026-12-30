---
title: Check upstream security advisories beyond Dependabot when refreshing dependencies
author: NetSecTech
date: 2026-12-30
branch: chore/security-2.8.335
id: l-556d0a45
scope: repo
status: active
src: agent
touches:
  - package.json
  - package-lock.json
---

## Decided
Compare locked versions with upstream advisories because maintainers can publish fixes before the reviewed databases list them. Check which calls the extension uses before describing exposure. A fix for an XML writer in the runtime dependency tree does not imply the SecureCRT reader was vulnerable.

## Tried and ruled out
Following the automated update alone left two glob exclusion bugs and an XML writer advisory unresolved. The upstream repositories had already published their fixes while the automated feeds only reported one pattern compilation issue.

## Watch out
Upstream ranges can omit an upper bound even when the advisory specifies a patched version. Cross-check ambiguous ranges against the reviewed record and release notes before deciding to upgrade.

In the code: package-lock.json holds the resolved versions. package.json overrides minimatch only under @vscode/vsce. Check the separate rimraf → glob path as well. src/utils/securecrtParser.ts uses XMLParser and XMLValidator.
