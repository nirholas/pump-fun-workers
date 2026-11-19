# AGENTS.md

Operating notes for AI coding agents (Claude Code, Codex, Cursor, Copilot and others) working in this repository. Everything here is derived from the files actually in the tree, so trust it over guesses, and update it when the facts change.

## What this repository is

A Cloudflare Worker that implements the MCP Streamable HTTP transport for AI agents to interact with pump.fun on Solana.

- Source: https://github.com/nirholas/pump-fun-workers
- Primary language: TypeScript
- License: Other (see the LICENSE file)

## Repository layout

- `src/index.ts`: HTTP transport (routing, Origin, limits, rate limiting)
- `src/mcp.ts`: JSON-RPC handling and MCP methods
- `src/tools.ts`, `src/executor.ts`, `src/validation.ts`: tool schemas, handlers, argument checks
- `src/pumpApi.ts`, `src/solana.ts`: pump.fun API and Solana RPC clients (PDA derivation lives in `solana.ts`)
- `src/curve.ts`, `src/holders.ts`, `src/format.ts`: bonding-curve decoding and math, holder arithmetic, output hygiene
- `test/`: `node --test` suites; every upstream call is stubbed
- `wrangler.toml`, `README.md`, `LICENSE`, `package.json`

## Setup

```bash
npm install
```

## Commands

| Task | Command |
|---|---|
| dev | `npm run dev` |
| lint | `npm run lint` (ESLint + typescript-eslint, strict) |
| typecheck | `npm run typecheck` (`tsc`, strict, no emit) |
| test | `npm test` (`node --test`, runs the TypeScript sources directly; every upstream call is stubbed) |
| bundle check | `npm run build` (`wrangler deploy --dry-run`, deploys nothing) |
| all of the above | `npm run check` (what CI runs) |

Run the test and lint commands above before you consider a change finished. If a command fails on code you did not touch, say so in your report instead of silently skipping it.

## Conventions

- TypeScript runs in strict mode; do not loosen `tsconfig.json` to make an error go away.
- `.env` and `.dev.vars` are gitignored; never commit credentials. A keyed `SOLANA_RPC_URL` belongs in a Wrangler secret, not in `wrangler.toml`.
- Everything is read-only. Never add a tool that signs or sends a transaction, and validate every argument in `validation.ts` before it reaches an upstream request.
- Commit messages follow Conventional Commits (`type(scope): summary`), matching the existing history.
- Read the surrounding code before adding to it, and match its naming, file organisation and error-handling style.
- Keep `README.md` accurate: if a change alters behaviour, commands or configuration, update the docs in the same commit.
- Do not leave TODO comments, stub functions, placeholder data or commented-out code behind. Finish what you start or leave it out.
- Small, focused commits with a subject line that describes the change, not the act of committing.

## Where to raise things

- Bugs and feature requests: https://github.com/nirholas/pump-fun-workers/issues
- Questions and ideas: https://github.com/nirholas/pump-fun-workers/discussions
- Security issues: report privately at https://github.com/nirholas/pump-fun-workers/security/advisories/new, never in a public issue.
