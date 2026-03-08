# Contributing

We welcome contributions to mac-audio-router-mcp. This document covers the basics.

## Getting started

```shell
git clone https://github.com/nickbeentjes/mac-audio-router-mcp.git
cd mac-audio-router-mcp
npm install
npm run build
```

## Development workflow

1. Create a branch from `main`
2. Make your changes in `src/`
3. Run `npm run build` to compile
4. Test with `npm run inspect` (MCP Inspector)
5. Submit a pull request

## Code style

- TypeScript with strict mode
- Use `async`/`await` over callbacks
- Log to stderr only (stdout is reserved for MCP JSON-RPC)
- Keep tool descriptions concise — they're shown to AI agents as context

## Adding a new tool

1. Add any new system interface functions to `src/audio.ts`
2. Register the tool in `src/index.ts` using `server.tool()`
3. Include clear `description` text — this is what the AI reads to decide when to call it
4. Add the tool to the table in `README.md`

## Testing

Test tools manually via the MCP Inspector:

```shell
npm run inspect
```

For automated testing, we use the MCP client SDK to call tools programmatically. If you add a tool, add a corresponding test.

## Pull requests

- Keep PRs focused on a single change
- Update `README.md` if you add or change a tool
- Include a description of what changed and why

## Reporting issues

Open an issue on GitHub with:

1. macOS version
2. Node.js version
3. Steps to reproduce
4. Expected vs actual behavior
5. Output from `get_audio_status` if relevant
