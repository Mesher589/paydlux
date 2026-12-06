# Official MCP Registry: 0.1.31 -> 0.1.32 refresh (owner device login required)
Ground truth (2026-11-30): registry has v0.1.31 active; npm latest 0.1.32 whose manifest already carries mcpName io.github.Mesher589/paydlux (validated against registry.npmjs.org root doc).
Steps (mcp-publisher already at ~/.local/bin):
1. Edit /Users/project1/server.json: top-level "version": "0.1.32" AND packages[0].version "0.1.32" (name must stay byte-identical: io.github.Mesher589/paydlux).
2. cd /Users/project1 && ~/.local/bin/mcp-publisher validate   (validates against live server)
3. Run as ONE command (device JWT expires in minutes — chained login+publish, run in a terminal you can watch):
   ~/.local/bin/mcp-publisher login github && ~/.local/bin/mcp-publisher publish
   -> opens https://github.com/login/device with a code; approve in browser.
4. Read back to verify: curl -s 'https://registry.modelcontextprotocol.io/v0/servers?search=paydlux' | grep -o '"version":"[^"]*"'  -> expect 0.1.32.
If validation quotes a stale npm mcpName despite correct data: publish the NEXT version instead of waiting (CDN caches the validator's read for hours).
